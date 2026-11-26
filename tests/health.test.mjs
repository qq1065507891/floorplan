// Health check regression tests: build a map of a small sample project and check which endpoints
// Health reports as open to anyone. Run with: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeProject, scanAndBuild, readGraph, cleanup } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const scripts = path.join(here, '..', 'skills', 'floorplan', 'scripts');

/** Copies a fixture to a temp folder, maps it as one module, and returns the built graph. */
function buildFixture(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `floorplan-${name}-`));
  fs.cpSync(path.join(here, 'fixtures', name), root, { recursive: true });
  fs.mkdirSync(path.join(root, 'floorplan'));
  fs.writeFileSync(path.join(root, 'floorplan', 'architecture.json'), JSON.stringify({
    project: { name, summary: 'Test fixture.' },
    nodes: [{ id: 'api', label: 'Server', kind: 'service', summary: 'The sample server.', paths: ['**'] }],
  }));
  for (const s of ['scan.mjs', 'build.mjs']) execFileSync(process.execPath, [path.join(scripts, s), root, '--no-claude-md'], { stdio: 'pipe' });
  const graph = JSON.parse(fs.readFileSync(path.join(root, 'floorplan', 'graph.json'), 'utf8'));
  fs.rmSync(root, { recursive: true, force: true });
  return graph;
}

/** "METHOD /path" for every endpoint Health reports as callable by anyone. */
function openEndpoints(graph) {
  return graph.health.issues
    .filter((i) => i.kind === 'unprotected-endpoint')
    .flatMap((i) => i.items.filter((id) => id.startsWith('r:')).map((id) => graph.routes[+id.slice(2)]))
    .map((r) => `${r.m} ${r.p}`)
    .sort();
}

test('FastAPI: Annotated dependency aliases count as sign-in checks (#4)', () => {
  const graph = buildFixture('fastapi-annotated');
  assert.ok(graph.routes.length >= 7, `expected the sample's 7 endpoints, found ${graph.routes.length}`);
  // imported alias (AdminUser), same-file alias (MemberUser), an alias whose dependency takes
  // AdminUser (OwnedOffice) and an alias whose own name reads as a check (AdminAccess) are all protected;
  // routes with only a database session (SessionDep, SqlSessionDep over get_sql_session) aren't
  assert.deepEqual(openEndpoints(graph), ['POST /comments', 'POST /feedback']);
});

test('FastAPI: public readiness and liveness endpoints are not security warnings (#7)', () => {
  const graph = buildFixture('fastapi-annotated');
  const paths = graph.routes.map((r) => r.p);
  assert.ok(paths.includes('/readyz'));
  assert.ok(paths.includes('/livez'));
  assert.ok(!openEndpoints(graph).includes('GET /readyz'));
  assert.ok(!openEndpoints(graph).includes('GET /livez'));
});

test('FastAPI: a named guard dependency is not a public endpoint (#7)', () => {
  const graph = buildFixture('fastapi-guard-name');
  assert.deepEqual(openEndpoints(graph), ['POST /billing/open']);
});

test('FastAPI: header tokens are guarded only when the handler validates them (#7)', () => {
  const graph = buildFixture('fastapi-header-guard');
  assert.ok(graph.routes.some((r) => r.p === '/invites/checked'));
  assert.deepEqual(openEndpoints(graph), ['POST /invites/unchecked']);
});

test('FastAPI: a signature validator in an imported helper protects the route (#7)', () => {
  const graph = buildFixture('fastapi-signature-helper');
  assert.ok(graph.routes.some((r) => r.p === '/webhook/verified'));
  assert.deepEqual(openEndpoints(graph), ['POST /webhook/unverified']);
});

test('FastAPI: checks added where a router is included count as sign-in checks', () => {
  const graph = buildFixture('fastapi-include-router');
  assert.equal(graph.routes.length, 4, `expected the sample's 4 endpoints, found ${graph.routes.length}`);
  // the router imported under another name (item_routes) still gets its prefix
  assert.ok(graph.routes.some((r) => r.p === '/items/{item_id}'), 'expected /items/{item_id}');
  // app.include_router(staff.router, dependencies=[Depends(require_admin)]) protects every staff route,
  // even with a package also called staff imported first; so does a check beside a database session,
  // over several lines; a database session alone (orders) protects nothing
  assert.deepEqual(openEndpoints(graph), ['POST /orders']);
});

test('Fastify: route-object hooks guard only their own route, not schema or neighbors', () => {
  const graph = buildFixture('fastify-object-guards');
  assert.deepEqual(openEndpoints(graph), [
    'POST /api/neighbor-open',
    'POST /api/object-open',
    'POST /api/object-schema-only',
  ]);
});

test('Express: a check before a named handler counts, and each route is judged on its own arguments', () => {
  const graph = buildFixture('express-named-handlers');
  assert.equal(graph.routes.length, 5, `expected the sample's 5 endpoints, found ${graph.routes.length}`);
  // router.post('/books', requireAuth, createBook) is protected; a handler named like a check
  // (updateUser) isn't a check, and a check on the next route doesn't protect the one before it
  assert.deepEqual(openEndpoints(graph), ['GET /api/books', 'POST /api/notes', 'PUT /api/users/:id']);
});

test('Flask: login decorators count, while logging and misplaced decorators do not (#123)', () => {
  const graph = buildFixture('flask-login');
  // login_required, login_required_json and logged_in_required count; log_call, logging_required and
  // logged_request are logging, and a check above the route line does nothing
  assert.equal(graph.routes.length, 7);
  assert.deepEqual(openEndpoints(graph), [
    'POST /actions/log-call',
    'POST /actions/logged',
    'POST /actions/logging',
    'POST /actions/misplaced',
  ]);
});

test('FastAPI: dependencies are judged by what they check, not only by their name (#112, #117, #102)', () => {
  const graph = buildFixture('fastapi-dependency-checks');
  assert.equal(graph.routes.length, 20, `expected the sample's 20 endpoints, found ${graph.routes.length}`);
  // checks: validate_api_key and validate_jwt (#112); a guard factory's result, a neutral-named factory's
  // result, a class whose __call__ raises 403 and a neutral name that raises 401 (#117 A, B); a factory's
  // result on the whole router (#117 C); a list kept in a constant (#117 D); a Depends() kept in a
  // variable, listed or as a parameter default (#102).
  // Still open: a schema validator (Depends(validate_payload), @validate), a page number, a lookup that
  // answers 404 and a factory that checks nothing, however they are passed.
  assert.deepEqual(openEndpoints(graph), [
    'PATCH /tickets/{ticket_id}',
    'POST /catalog',
    'POST /drafts',
    'POST /notes/paged',
    'POST /notes/paged-default',
    'POST /orders/{order_id}/copy',
    'POST /orders/{order_id}/export',
    'POST /orders/{order_id}/notes',
    'PUT /tickets/{ticket_id}',
  ]);
});

test("Hono routers under arbitrary variable names are scanned, and mounts compose (#98)", () => {
  const graph = buildFixture("hono-named-routers");
  const paths = graph.routes.map((r) => `${r.m} ${r.p}`).sort();
  // routes on frentes/croquis (arbitrary names) appear under their router prefixes
  for (const suffix of ["frentes/lista", "frentes/vieja", "croquis/mapa", "health"]) {
    assert.ok(paths.some((p) => p.endsWith(suffix)), `expected a route ending in ${suffix}, got: ${paths}`);
  }
  // each module router keeps its own prefix: croquis's mount must not leak onto frentes routes
  assert.ok(!paths.some((p) => p.endsWith("croquis/lista")), `unexpected cross-router prefix, got: ${paths}`);
});

// A zh map localizes what a person reads in the Health panel: each finding's title and detail, and the
// "what was checked" lines. An en map keeps exactly the strings it always had.
const zhFiles = () => ({
  'package.json': JSON.stringify({ name: 'sample', dependencies: { express: '^4.19.0' } }),
  'index.js': "require('./app.js');\n",
  'app.js': `const stripeKey = '${['sk_live_', '9fK2mQ7pR4tX8vN3bC6hJ1dW'].join('')}';\nmodule.exports = { stripeKey };\n`,
  '.env': `DB_PASSWORD=${['Sup3r', 'S3cret', 'Passw0rd'].join('')}\n`,
});
const archWith = (language) => ({
  project: { name: 'Sample', summary: 'A sample app.', ...(language ? { language } : {}) },
  nodes: [{ id: 'app', label: 'App', kind: 'service', summary: 'The app.', paths: ['**'] }],
});

test('a Chinese map writes health findings and what was checked in Chinese, and English keeps its strings', () => {
  const enRoot = makeProject(zhFiles(), { arch: archWith() });
  const zhRoot = makeProject(zhFiles(), { arch: archWith('zh') });
  try {
    scanAndBuild(enRoot);
    scanAndBuild(zhRoot);
    const en = readGraph(enRoot).health;
    const zh = readGraph(zhRoot).health;
    assert.ok(en.issues.some((i) => i.kind === 'secret'), 'expected a secret finding');
    assert.ok(en.issues.some((i) => i.kind === 'env-file'), 'expected an .env finding');
    assert.equal(zh.issues.length, en.issues.length);
    assert.match(en.issues.find((i) => i.kind === 'secret').title, /^A secret key is written into app\.js$/);
    assert.match(en.issues.find((i) => i.kind === 'env-file').title, /private settings file/);
    for (const issue of zh.issues) {
      assert.match(issue.title, /[\u4e00-\u9fff]/, `${issue.kind} title should be Chinese: ${issue.title}`);
      assert.match(issue.detail, /[\u4e00-\u9fff]/, `${issue.kind} detail should be Chinese: ${issue.detail}`);
    }
    const enChecks = en.checked.map((c) => c.check).join(',');
    assert.equal(zh.checked.map((c) => c.check).join(','), enChecks, 'same checks, same order');
    for (const c of zh.checked) {
      assert.match(c.label, /[\u4e00-\u9fff]/, `label should be Chinese: ${c.label}`);
      assert.match(c.text, /[\u4e00-\u9fff]/, `text should be Chinese: ${c.text}`);
    }
    assert.deepEqual(zh.issues.map((i) => i.severity), en.issues.map((i) => i.severity), 'severities stay the same');
  } finally { cleanup(enRoot); cleanup(zhRoot); }
});

test('a Chinese map counts the Supabase tables it checked instead of printing undefined', () => {
  const files = {
    'package.json': JSON.stringify({ name: 'sample' }),
    'supabase/migrations/20240101000000_init.sql': 'create table public.items (id uuid primary key, name text);\n',
  };
  const root = makeProject(files, { arch: archWith('zh') });
  try {
    scanAndBuild(root);
    const health = readGraph(root).health;
    const row = health.checked.find((c) => c.check === 'supabase');
    assert.ok(row, 'a Supabase check row');
    assert.doesNotMatch(row.text, /undefined/, `text was: ${row.text}`);
    assert.match(row.text, /检查了迁移记录里的 1 张表/);
  } finally { cleanup(root); }
});
