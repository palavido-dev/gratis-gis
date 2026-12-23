// SPDX-License-Identifier: AGPL-3.0-or-later
// A tiny stand-in for the portal API, only to check that the load test
// scripts run end to end. It keeps nothing and measures nothing real.
//   node tools/loadtest/selftest/mock-portal.mjs 4010
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const port = Number(process.argv[2] || 4010);
const items = new Map();
const features = new Map();
const keys = new Set();
let throttleEvery = Number(process.env.MOCK_THROTTLE_EVERY || 0);
let n = 0;
let version = 0;

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body ?? null) : body);
};

createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const url = new URL(req.url, `http://localhost:${port}`);
  const p = url.pathname;
  const base = `http://localhost:${port}`;
  const m = req.method;
  if (p.startsWith('/put/')) { keys.add(p.slice(5)); return send(res, 200, {}); }
  if (!/^Bearer \S+/.test(req.headers.authorization ?? '')) return send(res, 401, { message: 'no key' });
  if (throttleEvery && ++n % throttleEvery === 0) { res.setHeader('Retry-After', '1'); return send(res, 429, { message: 'slow down' }); }
  const body = raw.length ? JSON.parse(raw.toString()) : null;
  const api = p.replace(/^\/api/, '');
  let r;
  if (m === 'POST' && api === '/items') {
    const id = randomUUID(); items.set(id, { id, ...body }); return send(res, 201, { id });
  } else if ((r = api.match(/^\/items\/([^/]+)\/purge$/)) && m === 'DELETE') {
    items.delete(r[1]); return send(res, 200, {});
  } else if ((r = api.match(/^\/items\/([^/]+)$/)) && m === 'DELETE') {
    return send(res, items.has(r[1]) ? 200 : 404, {});
  } else if ((r = api.match(/^\/items\/([^/]+)$/)) && m === 'GET') {
    return send(res, 200, items.get(r[1]) ?? {});
  } else if (/\/field-access$/.test(api)) {
    return send(res, 200, { photosAfterRecord: true });
  } else if (/\/delta$/.test(api)) {
    const since = url.searchParams.get('since');
    // As the real server does: a whole-number cursor or nothing.
    if (since !== null && !/^\d+$/.test(since)) return send(res, 400, { message: 'since must be a non-negative integer' });
    return send(res, 200, { syncVersion: version, since: Number(since ?? 0), changes: [], truncated: false });
  } else if (/\/features-page$/.test(api)) {
    return send(res, 200, { features: [], total: 0 });
  } else if (/\/tile\/\d+\/\d+\/\d+\.mvt$/.test(api)) {
    return send(res, 200, 'tile', 'application/vnd.mapbox-vector-tile');
  } else if (m === 'POST' && /\/layers\/[^/]+\/features$/.test(api)) {
    for (const f of body.features) features.set(f.globalId, f);
    version += 1;
    return send(res, 201, { inserted: body.features.length });
  } else if (m === 'POST' && api === '/storage/presign-upload') {
    const key = `feature-attachment/${randomUUID()}`;
    return send(res, 200, { uploadUrl: `${base}/put/${key}`, key, publicUrl: `${base}/pub/${key}` });
  } else if (m === 'POST' && /\/features\/([^/]+)\/attachments$/.exec(api)) {
    const fid = /\/features\/([^/]+)\/attachments$/.exec(api)[1];
    if (!features.has(fid)) return send(res, 404, { message: 'no feature' });
    if (!keys.has(body.storageKey)) return send(res, 400, { message: 'not uploaded' });
    return send(res, 201, {});
  }
  send(res, 404, { message: `mock has no ${m} ${api}` });
}).listen(port, () => console.log(`mock portal on ${port}`));
