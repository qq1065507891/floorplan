// floorplan-ask: answers the Floorplan map's questions with the current DSH model.
//
// The plugin registers one loopback-only HTTP prefix on the DSH web server and publishes its URL + a random
// token to ~/.floorplan-ask/endpoint.json, which the map's own server (floorplan/serve.mjs) reads. No API
// key, no agent session, no tools: each question is one streamed completion through the harness's llm service.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PREFIX, createHandler, routeOf } from './lib/ask.mjs';
import { endpointFile, publishEndpoint } from './lib/endpoint.mjs';

export const inject = ['llm', 'webServer'];
// One source of truth for the version: the manifest the plugin manager installs.
export const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

function logTo(file) {
  return (...parts) => {
    try {
      const line = `${new Date().toISOString()} ${parts.join(' ')}\n`;
      fs.appendFileSync(file, line);
    } catch {}
  };
}

export function apply(ctx, config = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const endpoint = process.env.FLOORPLAN_ASK_ENDPOINT || endpointFile();
  const log = logTo(path.join(path.dirname(endpoint), 'plugin.log'));
  const getRoute = () => routeOf(ctx, config);

  ctx.effect(() => {
    const unregister = ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: createHandler({ token, llm: ctx.llm, version: VERSION, getRoute, log }),
    });
    log('route registered', PREFIX);
    return () => {
      try {
        unregister?.();
      } catch {}
      log('route removed');
    };
  }, 'floorplan-ask route');

  ctx.effect(() => {
    const dispose = publishEndpoint({ webServer: ctx.webServer, getRoute, token, version: VERSION, file: endpoint, log });
    return () => {
      dispose();
      log('endpoint removed');
    };
  }, 'floorplan-ask endpoint');
}
