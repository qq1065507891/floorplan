import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import {
  PREFIX, TOKEN_HEADER, isLoopback, leafOf, askModel, createHandler,
} from '../dsh/floorplan-ask/lib/ask.mjs';
import {
  endpointFile, writeEndpoint, removeEndpoint, publishEndpoint,
} from '../dsh/floorplan-ask/lib/endpoint.mjs';
import { inject, apply } from '../dsh/floorplan-ask/index.js';

const VERSION = '1.0.0';
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' };
const STREAM = [
  { type: 'text-delta', index: 0, text: '第一段' },
  { type: 'text-delta', index: 0, text: '第二段' },
  { type: 'finish', reason: { kind: 'stop' } },
];

function fakeLlm(feed = STREAM) {
  const calls = [];
  return {
    calls,
    listProviders: () => [{ id: 'deepseek-official' }, { id: 'deepseek-account' }],
    stream(options) {
      calls.push(options);
      return (async function* generate() {
        for (const chunk of feed) yield chunk;
      })();
    },
  };
}

function handlerUnderTest({ feed = STREAM, token = 'tok', route = ROUTE } = {}) {
  const llm = fakeLlm(feed);
  const handler = createHandler({
    token,
    llm,
    version: VERSION,
    getRoute: () => route,
    log: () => {},
  });
  return { handler, llm };
}

function request({ method = 'GET', url = `${PREFIX}/health`, headers = {}, body, peer = '127.0.0.1' } = {}) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(body, 'utf8')]);
  stream.method = method;
  stream.url = url;
  stream.headers = { host: '127.0.0.1:51474', [TOKEN_HEADER]: 'tok', ...headers };
  stream.socket = { remoteAddress: peer };
  return stream;
}

function response() {
  const res = { status: 0, headers: {}, body: '' };
  res.done = new Promise((resolve) => { res.finish = resolve; });
  res.writeHead = (status, headers) => {
    res.status = status;
    res.headers = headers || {};
    return res;
  };
  res.end = (chunk = '') => {
    res.body = String(chunk);
    res.finish();
    return res;
  };
  return res;
}

async function call(handler, opts) {
  const req = request(opts);
  const res = response();
  handler(req, res);
  await Promise.race([
    res.done,
    new Promise((_, reject) => setTimeout(() => reject(new Error('response never ended')), 2000)),
  ]);
  return { status: res.status, headers: res.headers, json: res.body ? JSON.parse(res.body) : null };
}

test('health reports the current provider, model, plugin and version', async () => {
  const { handler } = handlerUnderTest();
  const { status, json } = await call(handler);
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.plugin, 'floorplan-ask');
  assert.equal(json.version, VERSION);
  assert.equal(json.provider, ROUTE.provider);
  assert.equal(json.model, ROUTE.model);
  assert.deepEqual(json.providers, ['deepseek-official', 'deepseek-account']);
});

test('ask returns the streamed text as the answer', async () => {
  const { handler, llm } = handlerUnderTest();
  const { status, json } = await call(handler, { method: 'POST', url: `${PREFIX}/ask`, body: JSON.stringify({ question: '这张图里有什么？' }) });
  assert.equal(status, 200);
  assert.equal(json.answer, '第一段第二段');
  assert.equal(json.provider, ROUTE.provider);
  assert.equal(llm.calls.length, 1);
});

test('ask passes the question as a content block, not a bare string', async () => {
  const llm = fakeLlm();
  const answer = await askModel({ llm, route: ROUTE, question: '这张图里有什么？' });
  assert.equal(answer.answer, '第一段第二段');
  assert.deepEqual(llm.calls[0].messages, [{ role: 'user', content: [{ type: 'text', text: '这张图里有什么？' }] }]);
  assert.equal(llm.calls[0].provider, ROUTE.provider);
  assert.equal(llm.calls[0].model, ROUTE.model);
});

test('ask refuses a missing or wrong token', async () => {
  const { handler } = handlerUnderTest();
  const missing = await call(handler, { method: 'POST', url: `${PREFIX}/ask`, headers: { [TOKEN_HEADER]: '' }, body: '{}' });
  assert.equal(missing.status, 401);
  const wrong = await call(handler, { url: `${PREFIX}/health`, headers: { [TOKEN_HEADER]: 'nope' } });
  assert.equal(wrong.status, 401);
});

test('every route refuses a request that is not from this machine', async () => {
  const { handler } = handlerUnderTest();
  const offHost = await call(handler, { url: `${PREFIX}/health`, headers: { host: 'evil.example:51474' } });
  assert.equal(offHost.status, 403);
  const offPeer = await call(handler, { url: `${PREFIX}/health`, peer: '10.0.0.5' });
  assert.equal(offPeer.status, 403);
});

test('ask refuses a body larger than 64KB', async () => {
  const { handler } = handlerUnderTest();
  const { status, json } = await call(handler, {
    method: 'POST',
    url: `${PREFIX}/ask`,
    body: JSON.stringify({ question: 'x'.repeat(66 * 1024) }),
  });
  assert.equal(status, 400);
  assert.match(json.error, /too large/i);
});

test('ask reports a failed model call as 502', async () => {
  const { handler } = handlerUnderTest({ feed: [{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }] });
  const { status, json } = await call(handler, { method: 'POST', url: `${PREFIX}/ask`, body: JSON.stringify({ question: 'hi' }) });
  assert.equal(status, 502);
  assert.equal(json.error, 'boom');
});

test('loopback and route helpers agree with the handler', () => {
  assert.equal(isLoopback({ headers: { host: '127.0.0.1:51474' }, socket: { remoteAddress: '::1' } }), true);
  assert.equal(isLoopback({ headers: { host: 'localhost:51474' }, socket: { remoteAddress: '::ffff:127.0.0.1' } }), true);
  assert.equal(isLoopback({ headers: { host: '[::1]:51474' }, socket: { remoteAddress: '::1' } }), true);
  assert.equal(isLoopback({ headers: { host: '192.168.1.9:51474' }, socket: { remoteAddress: '127.0.0.1' } }), false);
  assert.equal(leafOf(`${PREFIX}/health`), 'health');
  assert.equal(leafOf(`${PREFIX}/ask`), 'ask');
  assert.equal(leafOf(`${PREFIX}/nope`), null);
  assert.equal(leafOf('/api/other'), null);
});

test('endpointFile lives under ~/.floorplan-ask', () => {
  assert.equal(endpointFile('/home/x'), path.join('/home/x', '.floorplan-ask', 'endpoint.json'));
});

test('writeEndpoint writes JSON mode 0600 and removeEndpoint deletes it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'floorplan-ask-test-'));
  const file = path.join(dir, 'nested', 'endpoint.json');
  try {
    writeEndpoint(file, { url: 'http://127.0.0.1:51474/api/floorplan-ask', token: 't' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { url: 'http://127.0.0.1:51474/api/floorplan-ask', token: 't' });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    removeEndpoint(file);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publishEndpoint writes the discovered URL and its disposer removes the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'floorplan-ask-pub-'));
  const file = path.join(dir, 'endpoint.json');
  const webServer = { getOrigin: () => 'http://127.0.0.1:51474/' };
  try {
    const dispose = publishEndpoint({ webServer, getRoute: () => ROUTE, token: 't', version: VERSION, file, log: () => {} });
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(payload.url, 'http://127.0.0.1:51474/api/floorplan-ask');
    assert.equal(payload.token, 't');
    assert.equal(payload.provider, ROUTE.provider);
    assert.equal(payload.model, ROUTE.model);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    dispose();
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('apply registers the loopback route and publishes the endpoint, and disposes both', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'floorplan-ask-apply-'));
  const file = path.join(dir, 'endpoint.json');
  const previous = process.env.FLOORPLAN_ASK_ENDPOINT;
  process.env.FLOORPLAN_ASK_ENDPOINT = file;
  const routes = [];
  const disposers = [];
  const ctx = {
    get: (name) => (name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } : undefined),
    effect: (fn) => { disposers.push(fn()); },
    llm: fakeLlm(),
    webServer: {
      register: (route) => {
        routes.push(route);
        return () => routes.splice(routes.indexOf(route), 1);
      },
      getOrigin: () => 'http://127.0.0.1:51474',
    },
  };
  try {
    assert.deepEqual(inject, ['llm', 'webServer']);
    apply(ctx, {});
    assert.equal(routes.length, 1);
    assert.equal(routes[0].kind, 'prefix');
    assert.equal(routes[0].path, PREFIX);
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(payload.url, 'http://127.0.0.1:51474/api/floorplan-ask');
    assert.equal(payload.provider, 'deepseek-official');
    assert.equal(payload.model, 'deepseek-flash');
    assert.equal(typeof payload.token, 'string');
    assert.ok(payload.token.length >= 32);
    for (const dispose of disposers) dispose();
    assert.equal(routes.length, 0);
    assert.equal(fs.existsSync(file), false);
  } finally {
    if (previous === undefined) delete process.env.FLOORPLAN_ASK_ENDPOINT;
    else process.env.FLOORPLAN_ASK_ENDPOINT = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
