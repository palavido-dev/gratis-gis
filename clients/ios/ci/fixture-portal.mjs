// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The fixture portal for the iOS simulator UI tests: a tiny HTTPS server that answers the routes the
// field app uses with the same recorded JSON the Android emulator tests use
// (clients/android/core/testing/src/main/resources/fixtures). It mirrors FixturePortal.kt, so the two
// clients are tested against one portal. No dependencies; plain Node.
//
//   node fixture-portal.mjs --cert cert.pem --key key.pem [--port 8443]
//
// Test hooks, for the XCUITest runner (not part of the portal):
//   GET  /__fixture/requests   every portal request so far, as JSON
//   A POST hook may carry &callid=<id>; a call whose id was already applied answers {} and changes nothing.
//   POST /__fixture/reset      clear that log
//   POST /__fixture/fail?path=<fragment>&status=500&times=1   refuse the next matching requests
//   POST /__fixture/set?attachments=<n>   how many attachments every feature reports having
//   POST /__fixture/set?storedfiles=<n>   how many files a record's Document question already holds
//   POST /__fixture/set?slider=1   add a 0 to 100 slider question to the form (the iPhone-only VoiceOver test)
//   POST /__fixture/set?formfirst=1   also list the form-only collection (no map, one table), as the Android fixture does
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((out, a, i, all) => (a.startsWith('--') ? [...out, [a.slice(2), all[i + 1]]] : out), []),
);
const port = Number(args.port ?? 8443);
const base = args.base ?? `https://localhost:${port}`;
const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '..', '..', 'android', 'core', 'testing', 'src', 'main', 'resources', 'fixtures');

const IDS = {
  collection: '00000000-0000-4000-8000-0000000000c1',
  map: '00000000-0000-4000-8000-0000000000a1',
  dataLayer: '00000000-0000-4000-8000-0000000000d1',
  form: '00000000-0000-4000-8000-0000000000f1',
  // The form-only collection and its one table (/__fixture/set?formfirst=1), the same items the Android fixture lists.
  formCollection: '00000000-0000-4000-8000-0000000000c2',
  formDataLayer: '00000000-0000-4000-8000-0000000000d2',
};
const LAYER_KEYS = ['points', 'lines', 'polygons'];
// A related table (visits to a sample point): added to the data layer here, not in the fixtures shared with Android.
const TABLE_KEY = 'visits';
const issuer = `${base}/auth/realms/gratis-gis`;

const text = (name) => readFileSync(join(fixtures, name), 'utf8').replaceAll('{{BASE}}', base);
const bytes = (name) => readFileSync(join(fixtures, name));

let log = [];
let failures = [];
// Ids of the hook calls already applied (see /__fixture below), newest last, capped.
const seenCalls = new Set();
let attachments = 0;
// How many files the one record already holds for its document question (/__fixture/set?storedfiles=<n>).
let storedFiles = 0;
// Whether the form carries a slider question (/__fixture/set?slider=1). The iPhone tests alone ask for it.
let withSlider = false;
// Whether the form carries an image hotspot question with an inline picture (/__fixture/set?hotspot=1). The iPhone tests alone ask for it.
let withHotspot = false;
// Whether the list also holds the form-only collection (/__fixture/set?formfirst=1). The iPhone tests alone ask for it.
let withFormFirst = false;
// Whether the form carries a sketch question (/__fixture/set?sketch=1). The iPhone tests alone ask for it.
let withSketch = false;
// A 1 x 1 pixel PNG, so a feature's attachment is a real picture the app can decode.
const PHOTO_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
let uploads = 0;

const b64 = (s) => Buffer.from(s).toString('base64url');
function accessToken() {
  const header = b64('{"alg":"none","typ":"JWT"}');
  const payload = b64(JSON.stringify({
    iss: issuer, sub: 'fixture-user-1', preferred_username: 'fixture.user', org_role: 'editor', exp: 4102444800,
  }));
  return `${header}.${payload}.fixture`;
}


// --- The portal's per-layer vector tiles (GET .../layers/{key}/tile/{z}/{x}/{y}.mvt), made on the fly from the
// recorded GeoJSON. The live (not downloaded) map draws from these. Minimal MVT: one layer, `features`.
const EXTENT = 4096;
const varint = (n) => {
  const out = [];
  let v = BigInt(n);
  while (v > 127n) { out.push(Number((v & 127n) | 128n)); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
};
const tag = (field, wire) => varint((field << 3) | wire);
const lenField = (field, buf) => Buffer.concat([tag(field, 2), varint(buf.length), buf]);
const strField = (field, s) => lenField(field, Buffer.from(s, 'utf8'));
const packed = (field, nums) => lenField(field, Buffer.concat(nums.map((n) => varint(n))));
const zigzag = (n) => (n << 1) ^ (n >> 31);

function worldPixel(lon, lat, z) {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const rad = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  return [x, y];
}

function geometryCommands(geometry, z, tx, ty) {
  const toTile = ([lon, lat]) => {
    const [x, y] = worldPixel(lon, lat, z);
    return [Math.round((x - tx) * EXTENT), Math.round((y - ty) * EXTENT)];
  };
  const cmds = [];
  let cx = 0;
  let cy = 0;
  const move = (pt) => { const [x, y] = toTile(pt); cmds.push(9, zigzag(x - cx), zigzag(y - cy)); cx = x; cy = y; };
  const lines = (pts) => {
    cmds.push((pts.length << 3) | 2);
    for (const pt of pts) { const [x, y] = toTile(pt); cmds.push(zigzag(x - cx), zigzag(y - cy)); cx = x; cy = y; }
  };
  switch (geometry.type) {
    case 'Point': move(geometry.coordinates); return { type: 1, cmds };
    case 'LineString': move(geometry.coordinates[0]); lines(geometry.coordinates.slice(1)); return { type: 2, cmds };
    case 'Polygon':
      for (const ring of geometry.coordinates) {
        const open = ring.slice(0, -1);
        move(open[0]); lines(open.slice(1)); cmds.push(15);
      }
      return { type: 3, cmds };
    default: return null;
  }
}

function coordsOf(geometry) {
  const c = geometry.coordinates;
  return geometry.type === 'Point' ? [c] : geometry.type === 'LineString' ? c : c.flat();
}

function tileFor(key, z, tx, ty) {
  const collection = JSON.parse(text(`layer-${key}-geojson.json`));
  const keys = [];
  const values = [];
  const feats = [];
  for (const f of collection.features) {
    const pts = coordsOf(f.geometry).map(([lon, lat]) => worldPixel(lon, lat, z));
    const lo = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1]))];
    const hi = [Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
    // Keep a feature in every tile its box touches, with a quarter tile of margin.
    if (hi[0] < tx - 0.25 || lo[0] > tx + 1.25 || hi[1] < ty - 0.25 || lo[1] > ty + 1.25) continue;
    const g = geometryCommands(f.geometry, z, tx, ty);
    if (!g) continue;
    const tags = [];
    for (const [k, v] of Object.entries(f.properties ?? {})) {
      if (v === null || v === undefined) continue;
      let ki = keys.indexOf(k);
      if (ki < 0) { ki = keys.length; keys.push(k); }
      const value = typeof v === 'number' ? Buffer.concat([tag(3, 1), (() => { const b = Buffer.alloc(8); b.writeDoubleLE(v); return b; })()])
        : strField(1, String(v));
      const vi = values.length;
      values.push(value);
      tags.push(ki, vi);
    }
    feats.push(Buffer.concat([packed(2, tags), tag(3, 0), varint(g.type), packed(4, g.cmds)]));
  }
  if (feats.length === 0) return Buffer.alloc(0);
  const layer = Buffer.concat([
    tag(15, 0), varint(2), strField(1, 'features'),
    ...feats.map((f) => lenField(2, f)),
    ...keys.map((k) => strField(3, k)),
    ...values.map((v) => lenField(4, v)),
    tag(5, 0), varint(EXTENT),
  ]);
  return lenField(3, layer);
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
}
const ok = (res, body) => send(res, 200, body);
const refuse = (res, status, message) => send(res, status, JSON.stringify({ statusCode: status, message }));

function route(req, res, url, body) {
  const { pathname: path } = url;
  const method = req.method;
  const realm = '/auth/realms/gratis-gis/';
  if (method === 'GET' && path === '/api/portal-info') return ok(res, text('portal-info.json'));
  if (method === 'GET' && path === `${realm}.well-known/openid-configuration`) return ok(res, text('openid-configuration.json'));
  if (method === 'POST' && path === `${realm}protocol/openid-connect/token`) {
    return ok(res, JSON.stringify({
      access_token: accessToken(), refresh_token: 'fixture-refresh-token', expires_in: 300, token_type: 'Bearer',
      scope: 'openid offline_access',
    }));
  }
  if (method === 'GET' && path === '/api/items') {
    if (url.searchParams.get('type') === 'basemap') return ok(res, text('items-basemaps.json'));
    const collections = JSON.parse(text('items-collections.json'));
    if (withFormFirst) collections.push(JSON.parse(text('item-formfirst-collection.json')));
    return ok(res, JSON.stringify(collections));
  }
  if (path.startsWith('/api/items/')) return itemsRoute(req, res, url, body, path.slice('/api/items/'.length).split('/'));
  if (method === 'POST' && path === '/api/storage/presign-upload') {
    uploads += 1;
    return ok(res, JSON.stringify({
      uploadUrl: `${base}/storage/upload/${uploads}`, key: `fixture/${uploads}`, publicUrl: `${base}/storage/public/${uploads}`,
      maxBytes: 20000000,
    }));
  }
  if (method === 'GET' && /^\/api\/storage\/fixture-photo-\d+\.png$/.test(path)) {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': PHOTO_PNG.length });
    return res.end(PHOTO_PNG);
  }
  if (method === 'PUT' && path.startsWith('/storage/upload/')) return send(res, 200, '', 'text/plain');
  if (method === 'POST' && path === '/api/field/queue-manifest') return send(res, 204, '', 'text/plain');
  return refuse(res, 404, `fixture has no route for ${method} ${path}`);
}

function itemsRoute(req, res, url, body, parts) {
  const method = req.method;
  const [id, second, key, ...tail] = parts;
  if (parts.length === 1 && method === 'GET') {
    const files = {
      [IDS.collection]: 'item-collection.json', [IDS.map]: 'item-map.json', [IDS.dataLayer]: 'item-datalayer.json', [IDS.form]: 'item-form.json',
      [IDS.formCollection]: 'item-formfirst-collection.json', [IDS.formDataLayer]: 'item-formfirst-datalayer.json',
    };
    if (id === IDS.form) {
      // The shared form has no location question; the iOS tests add one so the form can be placed on a map (pick on map).
      const form = JSON.parse(text(files[id]));
      form.data.questions.push({ id: 'where', type: 'geopoint', label: 'Where' });
      // A document question, only for the tests that take a stored file off a record (it lengthens every form).
      if (storedFiles > 0) form.data.questions.push({ id: 'doc', type: 'file', label: 'Document' });
      if (withSlider) form.data.questions.push({ id: 'ratio', type: 'slider', label: 'Ground cover (percent)', min: 0, max: 100, step: 5 });
      if (withHotspot) form.data.questions.push({ id: 'spot', type: 'image-hotspot', label: 'Spot', imageUrl: `data:image/png;base64,${PHOTO_PNG.toString('base64')}`, maxPoints: 3 });
      // Text questions after the picture keep the form long enough to scroll on an iPad too, so the swipe tests can run there.
      if (withHotspot) for (let n = 1; n <= 8; n++) form.data.questions.push({ id: `spotnote${n}`, type: 'text', label: `Spot note ${n}` });
      if (withSketch) form.data.questions.push({ id: 'plan', type: 'sketch', label: 'Plan' });
      return ok(res, JSON.stringify(form));
    }
    if (id === IDS.dataLayer) {
      // The shared data layer has no related table; the iOS tests add one (Visits, many to one Sample points), so a
      // sample point's details offer "Add visit" and the related-record flow can be driven in the simulator.
      const layer = JSON.parse(text(files[id]));
      layer.data.layers.push({
        id: TABLE_KEY, label: 'Visits', name: TABLE_KEY, recordName: 'Visit',
        fields: [
          { name: 'point_id', type: 'string', label: 'Point', nullable: true },
          { name: 'note', type: 'string', label: 'Note', nullable: true },
        ],
        parentFkColumn: 'point_id', parentLayerId: 'points', onParentDelete: 'delete',
        editingEnabled: true, attachmentsEnabled: false, editingPolicy: 'all-rows', featureCount: 0,
      });
      return ok(res, JSON.stringify(layer));
    }
    return files[id] ? ok(res, text(files[id])) : refuse(res, 404, `No item ${id}`);
  }
  if (method === 'GET' && parts.length === 2 && second === 'offline-areas' && id === IDS.collection) return ok(res, text('offline-areas.json'));
  if (method === 'GET' && parts.length === 4 && second === 'offline-packages' && parts[3] === 'file' && id === IDS.collection) {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    return res.end(bytes('basemap.pmtiles'));
  }
  if (id === IDS.formDataLayer && second === 'layers' && parts.length >= 4) {
    // The form-only collection's one table has no records and no shape.
    if (key !== 'responses') return refuse(res, 404, `No layer ${key}`);
    if (method === 'GET' && tail.join('/') === 'geojson') return ok(res, JSON.stringify({ type: 'FeatureCollection', features: [] }));
    if (method === 'GET' && tail.join('/') === 'delta') return ok(res, text('layer-delta.json'));
    if (method === 'GET' && tail.join('/') === 'features') return ok(res, JSON.stringify({ type: 'FeatureCollection', features: [] }));
    return refuse(res, 404, `fixture has no route for ${method} /api/items/${parts.join('/')}`);
  }
  if (id === IDS.dataLayer && second === 'layers' && parts.length >= 4) {
    if (!LAYER_KEYS.includes(key) && key !== TABLE_KEY) return refuse(res, 404, `No layer ${key}`);
    // The related table has no shape and no records: every read of it is an empty collection.
    const empty = JSON.stringify({ type: 'FeatureCollection', features: [] });
    if (key === TABLE_KEY && method === 'GET' && (tail.join('/') === 'geojson' || tail.join('/') === 'features')) return ok(res, empty);
    if (key === TABLE_KEY && method === 'GET' && tail[0] === 'tile') { res.writeHead(200, { 'content-type': 'application/vnd.mapbox-vector-tile' }); return res.end(Buffer.alloc(0)); }
    if (key === TABLE_KEY && method === 'GET' && tail.join('/') === 'delta') return ok(res, text('layer-delta.json'));
    if (method === 'GET' && tail.join('/') === 'geojson') return ok(res, text(`layer-${key}-geojson.json`));
    if (method === 'GET' && tail[0] === 'tile' && tail.length === 4) {
      const [z, x, yMvt] = [Number(tail[1]), Number(tail[2]), Number(tail[3].replace('.mvt', ''))];
      res.writeHead(200, { 'content-type': 'application/vnd.mapbox-vector-tile' });
      return res.end(tileFor(key, z, x, yMvt));
    }
    if (method === 'GET' && tail.join('/') === 'delta') return ok(res, text('layer-delta.json'));
    if (method === 'POST' && tail.join('/') === 'features') {
      let globalIds = [];
      try { globalIds = (JSON.parse(body).features ?? []).map((f) => f.globalId); } catch { /* answer an empty insert */ }
      return ok(res, JSON.stringify({ inserted: globalIds.length, deduplicated: 0, globalIds }));
    }
    if (method === 'GET' && tail.join('/') === 'features') {
      // The single-feature lookup the live map's details use: `?entity=<global id>`.
      const entity = url.searchParams.get('entity');
      const found = entity ? JSON.parse(text(`layer-${key}-geojson.json`)).features.filter((f) => f.properties?._global_id === entity) : [];
      if (storedFiles > 0) {
        for (const f of found) {
          f.properties.doc = Array.from({ length: storedFiles }, (_, i) => ({
            name: `survey-${i + 1}.pdf`, mimeType: 'application/pdf', sizeBytes: 1024, key: `feature-attachment/survey-${i + 1}.pdf`,
            url: `${base}/api/storage/survey-${i + 1}.pdf`,
          }));
        }
      }
      return ok(res, JSON.stringify({ type: 'FeatureCollection', features: found }));
    }
    if ((method === 'PATCH' || method === 'DELETE') && tail[0] === 'features' && tail.length === 2) {
      return ok(res, JSON.stringify({ properties: { _global_id: tail[1], _observation_id: `obs-after-${tail[1]}` } }));
    }
    if (method === 'DELETE' && tail[0] === 'features' && tail[2] === 'attachments' && tail.length === 4) {
      // Deleting one attachment: 204 with no body, the answer the apps expect.
      if (!/^Bearer /.test(req.headers.authorization ?? '') || !req.headers['x-data-collection-id']) return refuse(res, 401, 'No token or collection');
      res.writeHead(204);
      return res.end();
    }
    if (method === 'GET' && tail[0] === 'features' && tail[2] === 'attachments' && tail.length === 3) {
      // Each attachment is a small picture served by this fixture at its own address under the API.
      return ok(res, JSON.stringify(Array.from({ length: attachments }, (_, i) => ({
        id: `att-${i + 1}`, fileName: `photo-${i + 1}.png`, mime: 'image/png', sizeBytes: PHOTO_PNG.length,
        storageUrl: `/api/storage/fixture-photo-${i + 1}.png`,
      }))));
    }
    if (method === 'GET' && tail[0] === 'features' && tail[2] === 'attachments' && tail[4] === 'download') {
      // The route the apps fetch a picture from (the same one the web uses); needs the sign-in token.
      if (!/^Bearer /.test(req.headers.authorization ?? '')) return refuse(res, 401, 'No token');
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': PHOTO_PNG.length });
      return res.end(PHOTO_PNG);
    }
    if (method === 'POST' && tail[0] === 'features' && tail[2] === 'attachments') return send(res, 201, '{"id":"attachment-1"}');
  }
  return refuse(res, 404, `fixture has no route for ${method} /api/items/${parts.join('/')}`);
}

// Timing and connection diagnostics, on stdout (CI keeps it in portal.log and prints it in the run summary): when a
// request arrives, how long it took, and every TLS handshake that failed. A simulator that cannot reach the portal
// shows up here as handshake errors or requests that never arrive, not as a mystery timeout in the app.
// Anything a client sent is printed with control characters removed, so it cannot forge log lines.
const plain = (value) => String(value ?? '').replace(/\n|\r/g, '').replace(/[^\x20-\x7e]/g, '?');
const stamp = () => new Date().toISOString().slice(11, 23);
const server = createServer({ cert: readFileSync(args.cert), key: readFileSync(args.key) }, (req, res) => {
  const started = Date.now();
  const chunks = [];
  res.on('finish', () => console.log(`${stamp()} ${plain(req.method)} ${plain(req.url.slice(0, 90))} ${res.statusCode} ${Date.now() - started}ms from ${plain(req.socket.remoteAddress)}`));
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url, base);
    const body = Buffer.concat(chunks).toString('utf8');
    if (url.pathname.startsWith('/__fixture/')) {
      // The test runner tries a hook again when it got no answer, with the same callid. A try that did arrive
      // the first time must not be applied twice (a "fail" rule would refuse twice as many requests).
      const callId = url.searchParams.get('callid');
      if (callId && req.method === 'POST') {
        if (seenCalls.has(callId)) return ok(res, '{}');
        seenCalls.add(callId);
        if (seenCalls.size > 500) seenCalls.delete(seenCalls.values().next().value);
      }
      if (url.pathname === '/__fixture/requests') return ok(res, JSON.stringify(log));
      if (url.pathname === '/__fixture/reset') { log = []; failures = []; attachments = 0; storedFiles = 0; withSlider = false; withHotspot = false; withSketch = false; withFormFirst = false; return ok(res, '{}'); }
      if (url.pathname === '/__fixture/fail') {
        failures.push({ path: url.searchParams.get('path') ?? '', status: Number(url.searchParams.get('status') ?? 500), times: Number(url.searchParams.get('times') ?? 1) });
        return ok(res, '{}');
      }
      if (url.pathname === '/__fixture/set') { attachments = Number(url.searchParams.get('attachments') ?? attachments); storedFiles = Number(url.searchParams.get('storedfiles') ?? storedFiles); withSlider = url.searchParams.get('slider') === '1' ? true : url.searchParams.get('slider') === '0' ? false : withSlider; withHotspot = url.searchParams.get('hotspot') === '1' ? true : url.searchParams.get('hotspot') === '0' ? false : withHotspot; withSketch = url.searchParams.get('sketch') === '1' ? true : url.searchParams.get('sketch') === '0' ? false : withSketch; withFormFirst = url.searchParams.get('formfirst') === '1' ? true : url.searchParams.get('formfirst') === '0' ? false : withFormFirst; return ok(res, '{}'); }
      return refuse(res, 404, 'no such hook');
    }
    const entry = { method: req.method, path: url.pathname, query: url.search.slice(1), authorization: req.headers.authorization ?? null, body: body.slice(0, 4000), status: 0 };
    log.push(entry);
    res.on('finish', () => { entry.status = res.statusCode; });
    const failure = failures.find((f) => f.times > 0 && url.pathname.includes(f.path));
    if (failure) { failure.times -= 1; return refuse(res, failure.status, `fixture refused with ${failure.status}`); }
    return route(req, res, url, body);
  });
});
server.on('tlsClientError', (err, socket) => console.log(`${stamp()} TLS handshake failed from ${plain(socket.remoteAddress)}: ${plain(err.code ?? err.message)}`));
server.on('secureConnection', (socket) => console.log(`${stamp()} connection from ${plain(socket.remoteAddress)}`));
// The test runner reuses one connection for its hook calls, a minute or more apart in a long test. Node closes an idle
// connection after 5 s by default, so the next call could land on a connection the server had just dropped and fail
// mid handshake. Keep them open for the length of a test run.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;

// No host: Node listens on both IPv6 and IPv4. The simulator tries ::1 first for localhost, and an IPv4-only
// listener made that attempt time out on a busy runner (a flaky sign-in).
server.listen(port, () => console.log(`fixture portal on ${base}`));
