// The DSH engine: a map built under DSH asks the floorplan-ask DSH plugin over loopback instead of
// running a CLI. The plugin is stood in for by a tiny HTTP server, so this runs without DSH installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO, shopApp, run, cleanup } from './helpers.mjs';

const FAKE_CLAUDE = path.join(REPO, 'tests', 'fixtures', 'fake-cli', 'fake-claude.mjs');
let root;
const servers = [];
const dshServers = [];

/** A stand-in for the floorplan-ask plugin: records each request, answers with a small JSON answer. */
async function fakeDsh() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      calls.push({ url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answer: JSON.stringify({ title: 'Mapped', answer: 'mapped' }) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  dshServers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}/api/floorplan-ask`, calls };
}

function writeEndpoint(url) {
  const file = path.join(root, `dsh-endpoint-${servers.length}.json`);
  fs.writeFileSync(file, JSON.stringify({
    url, token: 'dsh-token', provider: 'deepseek-official', model: 'deepseek-flash', version: '1.0.0', pid: process.pid,
  }, null, 2));
  return file;
}

/** Starts the map's server with these environment overrides. */
async function serve(env) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, [path.join(root, 'floorplan', 'serve.mjs'), '--port', String(port), '--no-open'], {
    cwd: root, env: { ...process.env, FLOORPLAN_NO_PROMPTS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(server);
  const base = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server didn't start: ${out}`)), 20000);
    server.stdout.on('data', (d) => { out += d; const m = /Floorplan: (http:\/\/\S+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
    server.on('exit', (code) => reject(new Error(`server exited (${code}): ${out}`)));
  });
  const html = await (await fetch(base + '/')).text();
  const page = JSON.parse(/window\.FLOORPLAN_SERVER=(\{.*?\});/.exec(html)[1]);
  const health = await (await fetch(base + '/api/health', { headers: { 'x-floorplan-token': page.token } })).json();
  return { base, token: page.token, page, health };
}

async function ask(s, question) {
  const r = await fetch(s.base + '/api/ask', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify({ question }),
  });
  return (await r.text()).split('\n\n').filter(Boolean).map((b) => ({ event: /^event: (\w+)/.exec(b)[1], data: JSON.parse(/^data: (.*)$/m.exec(b)[1]) }));
}
const pick = (events, name) => events.filter((e) => e.event === name).map((e) => e.data);

before(() => { root = shopApp(); run('scan.mjs', root); run('build.mjs', root, '--no-claude-md', '--agent', 'dsh'); });
after(async () => {
  await Promise.all(servers.filter((s) => s.exitCode === null).map((s) => new Promise((resolve) => { s.once('exit', resolve); s.kill(); })));
  await Promise.all(dshServers.map((s) => new Promise((resolve) => s.close(resolve))));
  cleanup(root);
});

test('a map built under DSH asks the DSH plugin over loopback and gets its answer', async () => {
  const fake = await fakeDsh();
  const endpoint = writeEndpoint(fake.url);
  const s = await serve({
    FLOORPLAN_ENGINE: 'dsh', FLOORPLAN_DSH_ENDPOINT: endpoint,
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-codex'),
  });
  assert.equal(s.page.engine, 'dsh');
  assert.equal(s.page.cli, true);
  assert.equal(s.page.version, 'deepseek-official/deepseek-flash');
  assert.deepEqual(s.health, {
    cli: true, engine: 'dsh', want: 'dsh', version: 'deepseek-official/deepseek-flash', path: 'DSH endpoint',
    provider: 'deepseek-official', model: 'deepseek-flash', plugin: 'floorplan-ask',
  });

  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'failure'), []);
  const [answer] = pick(events, 'answer');
  assert.equal(answer.answer, 'mapped');
  assert.equal(pick(events, 'start').length, 1);

  const [call] = fake.calls;
  assert.equal(call.url, '/api/floorplan-ask/ask');
  assert.equal(call.headers['x-floorplan-token'], 'dsh-token');
  assert.equal(call.body.question, 'How do refunds work?');
  // the plugin has no tools, so the question carries the map's own names and the answer schema
  assert.match(call.body.system, /Server/);
  assert.match(call.body.system, /Return only one JSON object/);
});

test('a map built under Claude Code never falls back to DSH, even with the endpoint file there', async () => {
  run('build.mjs', root, '--no-claude-md', '--agent', 'claude'); // the map now says Claude Code built it
  const fake = await fakeDsh();
  const endpoint = writeEndpoint(fake.url);
  const s = await serve({
    FLOORPLAN_ENGINE: '', FLOORPLAN_DSH_ENDPOINT: endpoint,
    FLOORPLAN_CLAUDE: FAKE_CLAUDE, FLOORPLAN_CODEX: path.join(root, 'no-such-codex'),
  });
  assert.equal(s.page.engine, 'claude');
  assert.equal(s.health.engine, 'claude');
  await ask(s, 'How do refunds work?');
  assert.deepEqual(fake.calls, [], 'DSH was never asked');
});
