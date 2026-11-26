// Where the map's server learns how to reach this plugin: a 0600 JSON file under ~/.floorplan-ask/.
// The plugin publishes it once the DSH web server has an origin, and removes it when the plugin unloads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PREFIX = '/api/floorplan-ask';

export function endpointFile(home = os.homedir()) {
  return path.join(home, '.floorplan-ask', 'endpoint.json');
}

export function writeEndpoint(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

export function removeEndpoint(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

export function payloadFor({ origin, token, route, version, pid = process.pid, now = () => new Date().toISOString() }) {
  return {
    url: `${String(origin).replace(/\/+$/, '')}${PREFIX}`,
    token,
    provider: route?.provider,
    model: route?.model,
    version,
    pid,
    updatedAt: now(),
  };
}

export function publishEndpoint({ webServer, getRoute, token, version, file, log = () => {}, pollMs = 500 }) {
  let written = false;
  let timer = null;
  const tick = () => {
    if (written) return;
    let origin;
    try {
      origin = webServer.getOrigin();
    } catch {
      return; // the web server is not listening yet
    }
    if (!origin) return;
    try {
      writeEndpoint(file, payloadFor({ origin, token, route: getRoute(), version }));
      written = true;
      log('published', file);
    } catch (error) {
      log('could not publish the endpoint:', error?.message);
    }
  };
  tick();
  if (!written) {
    timer = setInterval(tick, pollMs);
    if (timer.unref) timer.unref();
  }
  return () => {
    if (timer) clearInterval(timer);
    removeEndpoint(file);
  };
}
