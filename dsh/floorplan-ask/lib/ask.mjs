// The floorplan-ask route: a loopback-only JSON endpoint that answers the Floorplan map's questions with
// the current DSH model. Everything here is plain Node, no tools, no filesystem access beyond the request
// body — the plugin's only job is one streamed model call per question.
import { Buffer } from 'node:buffer';

export const PREFIX = '/api/floorplan-ask';
export const TOKEN_HEADER = 'x-floorplan-token';
export const PLUGIN = 'floorplan-ask';
// The map's server sends the question plus a map summary of at most 40,000 characters (about 120 KB in
// Chinese); leave room for that and the JSON wrapper.
export const MAX_BODY = 256 * 1024;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// The browser talks to the DSH web server on a loopback address; a request from anywhere else, or one whose
// Host header was rewritten, is not the map asking.
export function isLoopback(req) {
  const hostPort = String(req?.headers?.host || '').trim().toLowerCase();
  const bracketed = hostPort.match(/^\[([^\]]+)\](?::\d+)?$/);
  const host = bracketed ? bracketed[1] : hostPort.split(':')[0];
  const peer = String(req?.socket?.remoteAddress || '');
  return LOOPBACK_HOSTS.has(host) && LOOPBACK_PEERS.has(peer);
}

export function leafOf(rawUrl) {
  const pathname = String(rawUrl || '').split(/[?#]/)[0];
  if (pathname === `${PREFIX}/health`) return 'health';
  if (pathname === `${PREFIX}/ask`) return 'ask';
  return null;
}

export function readJsonBody(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(new Error('body too large'));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        return resolve(JSON.parse(text));
      } catch (error) {
        return reject(Object.assign(new Error('body is not JSON'), { cause: error }));
      }
    });
    req.on('error', (error) => fail(error));
  });
}

function reply(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function routeOf(ctx, config = {}) {
  const selection = ctx?.get?.('agentDefaultModel')?.currentSelection?.();
  return {
    provider: selection?.provider ?? config.provider ?? 'deepseek-official',
    model: selection?.model ?? config.model ?? 'deepseek-flash',
    reasoningEffort: selection?.reasoningEffort,
  };
}

export async function askModel({ llm, route, question, system, timeoutMs = 120000, signal }) {
  if (!llm || typeof llm.stream !== 'function') throw new Error('the llm service is not available');
  const controller = new AbortController();
  // A caller's signal (the map tab went away) and our own timeout both stop the model call.
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('timed out')), timeoutMs);
  let text = '';
  let finish = null;
  try {
    const options = {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      ...(system ? { system } : {}),
      // DSH adapters take content blocks, never a bare string: a string reaches the transport layer as
      // undefined and surfaces as "DeepSeek Messages transport failed".
      messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
      signal: controller.signal,
    };
    for await (const chunk of llm.stream(options)) {
      if (chunk.type === 'text-delta') text += chunk.text;
      else if (chunk.type === 'finish') finish = chunk.reason;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
  if (finish && finish.kind !== 'stop') {
    throw new Error(finish.failure?.message || `the model stopped with ${finish.kind}`);
  }
  return { answer: text.trim(), provider: route.provider, model: route.model };
}

export function createHandler({ token, llm, version, getRoute, log = () => {} }) {
  const providerIds = () => {
    try {
      return (llm.listProviders?.() ?? []).map((provider) => provider.id);
    } catch {
      return [];
    }
  };
  return function handler(req, res) {
    const run = async () => {
      if (!isLoopback(req)) return reply(res, 403, { error: 'forbidden' });
      if ((req.headers?.[TOKEN_HEADER] || '') !== token) return reply(res, 401, { error: 'unauthorized' });
      const leaf = leafOf(req.url);
      if (leaf === 'health') {
        return reply(res, 200, { ok: true, plugin: PLUGIN, version, ...getRoute(), providers: providerIds() });
      }
      if (leaf === 'ask') {
        // The map may go away mid-answer (a closed tab, a reload): stop the model call with it.
        const controller = new AbortController();
        const gone = () => { if (!res.writableEnded) controller.abort(); };
        res.on?.('close', gone);
        try {
          let body;
          try {
            body = await readJsonBody(req);
          } catch (error) {
            return reply(res, 400, { error: error.message });
          }
          const question = String(body?.question ?? '').trim();
          if (!question) return reply(res, 400, { error: 'question is empty' });
          const route = getRoute();
          const answer = await askModel({ llm, route, question, signal: controller.signal, system: body?.system ? String(body.system) : undefined });
          if (controller.signal.aborted) return;
          return reply(res, 200, { ...answer, plugin: PLUGIN, version });
        } catch (error) {
          if (controller.signal.aborted) return; // the map closed; nobody is waiting for this answer
          log('ask failed:', error?.message);
          return reply(res, 502, { error: error?.message || 'the model call failed' });
        } finally {
          res.off?.('close', gone);
        }
      }
      return reply(res, 404, { error: 'not found' });
    };
    run().catch((error) => {
      log('handler failed:', error?.message);
      try {
        if (!res.headersSent) reply(res, 500, { error: error?.message || 'handler failed' });
        else res.end();
      } catch {}
    });
  };
}
