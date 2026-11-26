// floorplan-ask (spike): a DSH host plugin that answers the Floorplan map's questions with the current
// DSH model. It registers a loopback-only HTTP route on the DSH web server and publishes {url, token}
// to ~/.floorplan-ask/endpoint.json so the map's own local server can find it. No API key, no agent
// session: the answer is one independent model call through the harness's `llm` service.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const inject = ['llm', 'webServer'];

const PREFIX = '/api/floorplan-ask-v2';
const DIR = path.join(os.homedir(), '.floorplan-ask');
const FILE = path.join(DIR, 'endpoint-v2.json');
const LOG = path.join(DIR, 'plugin-v2.log');
const VERSION = '0.2.0';
const BUILD = 'v2';

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}\n`;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(LOG, line);
  } catch {}
}

export function apply(ctx, config = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  log('apply', VERSION, BUILD, 'pid', process.pid);

  const currentRoute = () => {
    const sel = ctx.get('agentDefaultModel')?.currentSelection?.();
    return {
      provider: sel?.provider ?? config.provider ?? 'deepseek-official',
      model: sel?.model ?? config.model ?? 'deepseek-flash',
      reasoningEffort: sel?.reasoningEffort,
    };
  };

  function reply(res, status, value) {
    const body = JSON.stringify(value);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 64 * 1024) {
          reject(new Error('body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve(text ? JSON.parse(text) : {});
        } catch (e) {
          reject(new Error(`not JSON: ${e.message}`));
        }
      });
      req.on('error', reject);
    });
  }

  function loopback(req) {
    const host = String(req.headers.host || '').split(':')[0].replace(/^\[|\]$/g, '');
    const peer = String(req.socket.remoteAddress || '');
    const hostOk = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const peerOk = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
    return hostOk && peerOk;
  }

  function describeError(e) {
    const parts = [String(e?.message ?? e)];
    if (e?.code) parts.push(`code=${e.code}`);
    let cause = e?.cause;
    for (let i = 0; cause && i < 3; i += 1) {
      parts.push(`cause[${i}]=${String(cause?.message ?? cause)}`);
      cause = cause?.cause;
    }
    return parts.join(' | ');
  }

  async function askModel(body) {
    const route = currentRoute();
    const question = String(body.question ?? '').slice(0, 8000);
    if (!question.trim()) throw new Error('question is empty');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timed out')), 120000);
    let text = '';
    let finish = null;
    try {
      const options = {
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
        ...(body.system ? { system: String(body.system).slice(0, 48000) } : {}),
        messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
        signal: controller.signal,
      };
      log('ask', route.provider, route.model, `q=${question.length}ch`);
      for await (const chunk of ctx.llm.stream(options)) {
        if (chunk.type === 'text-delta') text += chunk.text;
        else if (chunk.type === 'finish') finish = chunk.reason;
      }
    } finally {
      clearTimeout(timer);
    }
    if (finish && finish.kind !== 'stop') {
      throw new Error(finish.failure?.message || `model call finished with ${finish.kind}`);
    }
    log('ask ok', `${text.length}ch`);
    return { answer: text.trim(), provider: route.provider, model: route.model, plugin: 'floorplan-ask-v2', version: VERSION };
  }

  function handler(req, res) {
    const run = async () => {
      if (!loopback(req)) return reply(res, 403, { error: 'forbidden' });
      if (req.headers['x-floorplan-token'] !== token) return reply(res, 401, { error: 'unauthorized' });
      const url = new URL(req.url || '/', 'http://localhost');
      const leaf = url.pathname.slice(PREFIX.length).replace(/^\/+/, '');
      if (leaf === 'health' && (req.method === 'GET' || req.method === 'HEAD')) {
        let providers = [];
        try {
          providers = ctx.llm.listProviders().map((p) => p.id);
        } catch {}
        return reply(res, 200, { ok: true, plugin: 'floorplan-ask-v2', version: VERSION, build: BUILD, ...currentRoute(), providers });
      }
      if (leaf === 'ask' && req.method === 'POST') {
        let body;
        try {
          body = await readJson(req);
        } catch (e) {
          return reply(res, 400, { error: e.message });
        }
        try {
          return reply(res, 200, await askModel(body));
        } catch (e) {
          log('ask failed', describeError(e));
          log('ask stack', String(e?.stack || '').split('\n').slice(0, 5).join(' ~ '));
          return reply(res, 502, { error: String(e?.message || e), detail: describeError(e) });
        }
      }
      return reply(res, 404, { error: 'not found' });
    };
    run().catch((e) => {
      log('handler failed', describeError(e));
      try {
        if (!res.headersSent) reply(res, 500, { error: String(e?.message || e) });
        else res.end();
      } catch {}
    });
  }

  ctx.effect(() => {
    const unregister = ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler });
    log('route registered', PREFIX);
    return () => {
      try {
        unregister?.();
      } catch {}
      log('route removed');
    };
  }, 'floorplan-ask route');

  ctx.effect(() => {
    let written = false;
    const tick = () => {
      if (written) return;
      let origin;
      try {
        origin = ctx.webServer.getOrigin();
      } catch {
        return;
      }
      try {
        const route = currentRoute();
        fs.mkdirSync(DIR, { recursive: true });
        const payload = {
          url: `${origin.replace(/\/$/, '')}${PREFIX}`,
          token,
          provider: route.provider,
          model: route.model,
          version: VERSION,
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        };
        fs.writeFileSync(FILE, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
        written = true;
        log('endpoint written', payload.url, route.provider, route.model);
      } catch (e) {
        log('endpoint write failed', e?.message);
      }
    };
    tick();
    const timer = setInterval(tick, 500);
    if (timer.unref) timer.unref();
    return () => {
      clearInterval(timer);
      try {
        fs.rmSync(FILE, { force: true });
      } catch {}
      log('endpoint removed');
    };
  }, 'floorplan-ask endpoint');
}
