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

/** A stand-in for the floorplan-ask plugin: records each request, answers health and questions. */
async function fakeDsh(answers = []) {
  const calls = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && /\/health$/.test(req.url)) {
      calls.push({ url: req.url, headers: req.headers, body: null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, plugin: 'floorplan-ask', version: '1.0.0', provider: 'deepseek-official', model: 'deepseek-flash' }));
      return;
    }
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      calls.push({ url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      const answer = answers.length ? answers.shift() : JSON.stringify({ title: 'Mapped', answer: 'mapped' });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answer }));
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

async function ask(s, question, mode) {
  const r = await fetch(s.base + '/api/ask', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify({ question, ...(mode ? { mode } : {}) }),
  });
  return (await r.text()).split('\n\n').filter(Boolean).map((b) => ({ event: /^event: (\w+)/.exec(b)[1], data: JSON.parse(/^data: (.*)$/m.exec(b)[1]) }));
}
const pick = (events, name) => events.filter((e) => e.event === name).map((e) => e.data);

// A model that has no tools sometimes answers with the tool call it wanted to make. The DSH path must
// never show that markup in the answer: it asks again, and if the model keeps trying it says so plainly.
const TOOL_CALL = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="bash">\n<｜｜DSML｜｜ parameter name="command" string="true">node floorplan/query.mjs find "redis"</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
const noCli = () => ({ FLOORPLAN_ENGINE: 'dsh', FLOORPLAN_CLAUDE: path.join(REPO, 'tests', 'fixtures', 'missing-claude'), FLOORPLAN_CODEX: path.join(REPO, 'tests', 'fixtures', 'missing-codex') });

test('a tool call from the model is retried, and only the JSON answer is shown', async () => {
  const dsh = await fakeDsh([TOOL_CALL, JSON.stringify({ title: 'No Redis', answer: 'Nothing here uses Redis.', items: [] })]);
  const s = await serve({ ...noCli(), FLOORPLAN_DSH_ENDPOINT: writeEndpoint(dsh.url) });
  const events = await ask(s, 'Does this app use Redis?');
  const answers = pick(events, 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].title, 'No Redis');
  assert.ok(!JSON.stringify(answers).includes('｜'), 'tool markup must never reach the answer');
  const posts = dsh.calls.filter((c) => c.body);
  assert.equal(posts.length, 2, 'asks once more after the tool call');
  assert.match(posts[1].body.question, /no tools/i);
  assert.ok(!/node floorplan\/query\.mjs/.test(posts[0].body.system), 'the DSH prompt must not offer the shell');
  assert.match(posts[0].body.system, /no tools/i);
});

test('when the model keeps asking to run tools, the map says so instead of showing the markup', async () => {
  const dsh = await fakeDsh([TOOL_CALL, TOOL_CALL]);
  const s = await serve({ ...noCli(), FLOORPLAN_DSH_ENDPOINT: writeEndpoint(dsh.url) });
  const events = await ask(s, 'Does this app use Redis?');
  assert.equal(pick(events, 'answer').length, 0);
  const failures = pick(events, 'failure');
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /tool/i);
  assert.ok(!JSON.stringify(events).includes('｜'));
});

test('the DSH prompt for a guided flow drops the shell and says there are no tools', async () => {
  const dsh = await fakeDsh([JSON.stringify({ title: 'A map is made', steps: [{ id: 'n:skill', note: 'start' }] })]);
  const s = await serve({ ...noCli(), FLOORPLAN_DSH_ENDPOINT: writeEndpoint(dsh.url) });
  const events = await ask(s, 'Show how a map is made', 'flow');
  const posts = dsh.calls.filter((c) => c.body);
  assert.equal(posts.length, 1);
  assert.ok(!/node floorplan\/query\.mjs/.test(posts[0].body.system), 'the flow prompt must not offer the shell');
  assert.match(posts[0].body.system, /no tools/i);
  assert.equal(pick(events, 'answer').length, 1);
});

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

  const [call] = fake.calls.filter((c) => c.body);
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

test('a stale endpoint file is ignored, and Ask says it is unavailable', async () => {
  const endpoint = writeEndpoint('http://127.0.0.1:1/api/floorplan-ask');
  const s = await serve({
    FLOORPLAN_ENGINE: 'dsh', FLOORPLAN_DSH_ENDPOINT: endpoint,
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-codex'),
  });
  assert.equal(s.page.cli, false);
  assert.equal(s.page.engine, null);
  assert.equal(s.health.cli, false);
  const events = await ask(s, 'How do refunds work?');
  assert.equal(pick(events, 'failure')[0].code, 'cli_missing');
});

test('an endpoint file that points off this machine is ignored', async () => {
  const endpoint = writeEndpoint('http://example.com/api/floorplan-ask');
  const s = await serve({
    FLOORPLAN_ENGINE: 'dsh', FLOORPLAN_DSH_ENDPOINT: endpoint,
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-codex'),
  });
  assert.equal(s.page.cli, false);
  assert.equal(s.page.engine, null);
});

test('with no CLI installed, a map built under Claude Code never silently uses DSH', async () => {
  run('build.mjs', root, '--no-claude-md', '--agent', 'claude');
  try {
    const fake = await fakeDsh();
    const endpoint = writeEndpoint(fake.url);
    const s = await serve({
      FLOORPLAN_ENGINE: '', FLOORPLAN_DSH_ENDPOINT: endpoint,
      FLOORPLAN_CLAUDE: path.join(root, 'no-such-claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-codex'),
    });
    assert.equal(s.page.cli, false);
    assert.equal(s.page.engine, null);
    await ask(s, 'How do refunds work?');
    assert.deepEqual(fake.calls.filter((c) => c.body), [], 'DSH was never asked');
  } finally {
    run('build.mjs', root, '--no-claude-md', '--agent', 'dsh');
  }
});

test('an answer in prose is asked once more for the JSON object', async () => {
  const fake = await fakeDsh(['I think refunds work like this: a customer asks, and money comes back.', JSON.stringify({ title: 'Refunds', answer: 'refunds' })]);
  const endpoint = writeEndpoint(fake.url);
  const s = await serve({
    FLOORPLAN_ENGINE: 'dsh', FLOORPLAN_DSH_ENDPOINT: endpoint,
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-codex'),
  });
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'failure'), []);
  assert.equal(pick(events, 'answer')[0].answer, 'refunds');
  const questions = fake.calls.filter((c) => c.body).map((c) => c.body.question);
  assert.equal(questions.length, 2);
  assert.match(questions[1], /Reply with only one JSON object/);
});

test('a big map is cut down to a summary the plugin accepts', async () => {
  const graphFile = path.join(root, 'floorplan', 'graph.json');
  const original = fs.readFileSync(graphFile, 'utf8');
  try {
    const graph = JSON.parse(original);
    graph.nodes = Array.from({ length: 1200 }, (_, i) => ({
      id: `part-${i}`, label: `部分 ${i}`, kind: 'module', summary: '这是一段用来把地图摘要撑大的说明文字。'.repeat(4),
    }));
    graph.files = []; graph.routes = []; graph.flows = []; graph.tour = [];
    fs.writeFileSync(graphFile, JSON.stringify(graph));
    const fake = await fakeDsh();
    const endpoint = writeEndpoint(fake.url);
    const s = await serve({
      FLOORPLAN_ENGINE: 'dsh', FLOORPLAN_DSH_ENDPOINT: endpoint,
      FLOORPLAN_CLAUDE: path.join(root, 'no-such-claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-codex'),
    });
    const events = await ask(s, 'What is in this map?');
    assert.deepEqual(pick(events, 'failure'), []);
    const [call] = fake.calls.filter((c) => c.body);
    // the map part is capped at 40,000 characters; the instructions and answer schema ride along
    assert.ok(call.body.system.length <= 46000, `summary was ${call.body.system.length} characters`);
    assert.match(call.body.system, /the rest of the map was left out/);
    assert.ok(Buffer.byteLength(JSON.stringify(call.body)) < 256 * 1024, 'the request fits the plugin body limit');
  } finally {
    fs.writeFileSync(graphFile, original);
  }
});
