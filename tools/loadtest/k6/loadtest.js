// SPDX-License-Identifier: AGPL-3.0-or-later
// k6 load test for one organization: field users syncing points with photos,
// and portal users looking at a map. Run it through ../run.sh, or see
// ../README.md for the environment variables.
//
// The field sync calls are the ones the phone apps make (see
// clients/android/feature/sync/BlobDrain.kt and PortalClient.kt):
//   GET  /items/:collection/field-access
//   GET  /items/:layer/layers/:key/delta?since=
//   POST /items/:layer/layers/:key/features            (the record first)
//   POST /storage/presign-upload                        (per photo)
//   PUT  <uploadUrl>                                    (no Authorization header)
//   POST /items/:layer/layers/:key/features/:id/attachments

import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Rate, Trend } from 'k6/metrics';

const STATE = JSON.parse(open(__ENV.STATE_FILE || '../results/state.json'));
const KEYS = open(__ENV.KEYS_FILE).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
if (KEYS.length === 0) throw new Error('KEYS_FILE has no keys');

const BASE = (STATE.base || '').replace(/\/+$/, '');
const SCENARIO = __ENV.SCENARIO || 'mixed'; // field | viewers | mixed
// A number from the environment. Unset or empty gives the default; 0 is a real value
// (PHOTOS_MAX=0 runs without photos).
const envNum = (name, dflt) => (__ENV[name] === undefined || __ENV[name] === '' ? dflt : Number(__ENV[name]));
const FIELD_USERS = Number(__ENV.FIELD_USERS || 50);
const VIEWERS = Number(__ENV.VIEWERS || Math.max(5, Math.round(FIELD_USERS / 5)));
const RAMP = __ENV.RAMP || '2m';
const HOLD = __ENV.HOLD || '10m';
const PHOTOS_MIN = envNum('PHOTOS_MIN', 2);
const PHOTOS_MAX = envNum('PHOTOS_MAX', 5);
const PHOTO_KB_MIN = Number(__ENV.PHOTO_KB_MIN || 1200);
const PHOTO_KB_MAX = Number(__ENV.PHOTO_KB_MAX || 3000);
const POINTS_MIN = envNum('POINTS_MIN', 1);
const POINTS_MAX = envNum('POINTS_MAX', 3);
// Pause between one sync pass and the next, per phone, in seconds.
const THINK_MIN = envNum('THINK_MIN', 20);
const THINK_MAX = envNum('THINK_MAX', 60);
const USE_COLLECTION = __ENV.USE_COLLECTION !== '0' && !!STATE.collectionId;

// One buffer of fake photo bytes, made once. A JPEG start and end marker
// wrap random data, so the size is realistic and the type is honest. The
// server stores the bytes and does not decode them.
const MAX_PHOTO = PHOTO_KB_MAX * 1024;
const photoPool = new Uint8Array(MAX_PHOTO);
for (let i = 0; i < MAX_PHOTO; i++) photoPool[i] = (Math.random() * 256) | 0;
photoPool[0] = 0xff; photoPool[1] = 0xd8; photoPool[MAX_PHOTO - 2] = 0xff; photoPool[MAX_PHOTO - 1] = 0xd9;

const syncPass = new Trend('sync_pass_ms', true);
const stepFieldAccess = new Trend('step_field_access_ms', true);
const stepDelta = new Trend('step_delta_ms', true);
const stepFeaturePost = new Trend('step_feature_post_ms', true);
const stepPresign = new Trend('step_presign_ms', true);
const stepPhotoPut = new Trend('step_photo_put_ms', true);
const stepRegister = new Trend('step_register_ms', true);
const stepTile = new Trend('step_tile_ms', true);
const stepFeaturesPage = new Trend('step_features_page_ms', true);
const stepMapOpen = new Trend('step_map_open_ms', true);
const throttled = new Counter('throttled_429');
// A 429 count and the number of active virtual users when it happened, per route.
const ROUTES = ['field-access', 'delta', 'feature post', 'presign', 'photo put', 'register', 'map open', 'tile', 'features page'];
const slug = (r) => r.replace(/ /g, '_').replace(/-/g, '_');
const throttledBy = {};
const throttledAt = {};
for (const r of ROUTES) {
  throttledBy[r] = new Counter(`throttled_${slug(r)}`);
  throttledAt[r] = new Trend(`throttled_${slug(r)}_users`);
}
const photosSent = new Counter('photos_sent');
const pointsSent = new Counter('points_sent');
const photoBytes = new Counter('photo_bytes_sent');
const failedSteps = new Rate('failed_steps');

const ramp = (target) => [
  { duration: RAMP, target },
  { duration: HOLD, target },
  { duration: '1m', target: 0 },
];

const scenarios = {};
if (SCENARIO !== 'viewers') {
  scenarios.field_sync = { executor: 'ramping-vus', exec: 'fieldSync', startVUs: 0, stages: ramp(FIELD_USERS), gracefulRampDown: '2m', gracefulStop: '2m' };
}
if (SCENARIO !== 'field') {
  scenarios.map_viewers = { executor: 'ramping-vus', exec: 'mapViewer', startVUs: 0, stages: ramp(VIEWERS), gracefulRampDown: '1m' };
}

export const options = {
  scenarios,
  summaryTrendStats: ['min', 'avg', 'med', 'p(95)', 'p(99)', 'max'],
  // Guidance, not a gate: a failed threshold marks the run, it does not stop it.
  thresholds: {
    failed_steps: ['rate<0.01'],
    sync_pass_ms: ['p(95)<60000'],
    step_feature_post_ms: ['p(95)<3000'],
    step_tile_ms: ['p(95)<1500'],
  },
};

function uuid() {
  const h = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += '-';
    else if (i === 14) s += '4';
    else if (i === 19) s += h[8 + ((Math.random() * 4) | 0)];
    else s += h[(Math.random() * 16) | 0];
  }
  return s;
}
const rnd = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
const keyFor = () => KEYS[(__VU - 1) % KEYS.length];

// A request that waits out a 429 the way the apps do, then tries again.
function call(method, url, body, params, trend, label) {
  let res;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = http.request(method, url, body, params);
    if (res.status !== 429) break;
    throttled.add(1);
    if (throttledBy[label]) { throttledBy[label].add(1); throttledAt[label].add(exec.instance.vusActive); }
    const wait = Number(res.headers['Retry-After']) || 2 ** (attempt + 1);
    sleep(Math.min(wait, 30));
  }
  if (trend) trend.add(res.timings.duration);
  const ok = res.status >= 200 && res.status < 300;
  failedSteps.add(!ok);
  check(res, { [`${label} ok`]: () => ok });
  return res;
}

function headers(extra) {
  const h = { Authorization: `Bearer ${keyFor()}`, 'Content-Type': 'application/json' };
  if (USE_COLLECTION) h['X-Data-Collection-Id'] = STATE.collectionId;
  return { headers: Object.assign(h, extra || {}) };
}

const layerPath = `/items/${STATE.layerItemId}/layers/${STATE.layerKey}`;
// Each phone's cursor: the layer's syncVersion from its last delta read, as the apps keep it.
const cursorByVu = {};

export function fieldSync() {
  const t0 = Date.now();
  const p = headers();

  if (USE_COLLECTION) call('GET', `${BASE}/items/${STATE.collectionId}/field-access`, null, p, stepFieldAccess, 'field-access');
  // A new phone asks for the current version only (since=0, one change). After that it asks for
  // everything past its cursor, which includes the other phones' new points.
  const first = cursorByVu[__VU] === undefined;
  const dres = call('GET', `${BASE}${layerPath}/delta?since=${first ? 0 : cursorByVu[__VU]}&limit=${first ? 1 : 500}`, null, p, stepDelta, 'delta');
  if (dres.status === 200) {
    const v = dres.json('syncVersion');
    if (typeof v === 'number') cursorByVu[__VU] = v;
  }

  const n = rnd(POINTS_MIN, POINTS_MAX);
  const [x0, y0, x1, y1] = STATE.bbox;
  const points = [];
  for (let i = 0; i < n; i++) {
    points.push({
      globalId: uuid(),
      geometry: { type: 'Point', coordinates: [x0 + Math.random() * (x1 - x0), y0 + Math.random() * (y1 - y0)] },
      properties: { asset_id: `LT-${__VU}-${__ITER}-${i}`, condition: 'Fair', notes: 'load test', inspector: `vu${__VU}`, visited_at: new Date().toISOString() },
    });
  }
  const created = call('POST', `${BASE}${layerPath}/features`, JSON.stringify({ features: points }), p, stepFeaturePost, 'feature post');
  if (created.status >= 200 && created.status < 300) pointsSent.add(n);
  else {
    sleep(rnd(THINK_MIN, THINK_MAX));
    return;
  }

  for (const pt of points) {
    const photos = rnd(PHOTOS_MIN, PHOTOS_MAX);
    for (let j = 0; j < photos; j++) {
      const size = rnd(PHOTO_KB_MIN, PHOTO_KB_MAX) * 1024;
      const pre = call('POST', `${BASE}/storage/presign-upload`, JSON.stringify({ kind: 'feature-attachment', contentType: 'image/jpeg', sizeBytes: size }), p, stepPresign, 'presign');
      if (pre.status !== 200 && pre.status !== 201) continue;
      const signed = pre.json();
      // The signed URL carries its own authorization, so the PUT sends none.
      const put = call('PUT', signed.uploadUrl, photoPool.buffer.slice(0, size), { headers: { 'Content-Type': 'image/jpeg' }, tags: { name: 'photo_put' } }, stepPhotoPut, 'photo put');
      if (put.status < 200 || put.status >= 300) continue;
      const reg = call('POST', `${BASE}${layerPath}/features/${pt.globalId}/attachments`, JSON.stringify({
        fileName: `lt-${__VU}-${__ITER}-${j}.jpg`, mime: 'image/jpeg', sizeBytes: size, storageKey: signed.key, storageUrl: signed.publicUrl,
      }), p, stepRegister, 'register');
      if (reg.status >= 200 && reg.status < 300) { photosSent.add(1); photoBytes.add(size); }
    }
  }
  syncPass.add(Date.now() - t0);
  sleep(rnd(THINK_MIN, THINK_MAX));
}

function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return [x, y];
}

export function mapViewer() {
  const p = { headers: { Authorization: `Bearer ${keyFor()}` } };
  call('GET', `${BASE}/items/${STATE.mapId}`, null, p, stepMapOpen, 'map open');
  const [x0, y0, x1, y1] = STATE.bbox;
  // Three pans at a random place in the seeded area, each a screenful of tiles.
  for (let pan = 0; pan < 3; pan++) {
    const lon = x0 + Math.random() * (x1 - x0);
    const lat = y0 + Math.random() * (y1 - y0);
    const z = rnd(13, 16);
    const [tx, ty] = lonLatToTile(lon, lat, z);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const r = call('GET', `${BASE}${layerPath}/tile/${z}/${tx + dx}/${ty + dy}.mvt`, null, Object.assign({ tags: { name: 'tile' } }, p), stepTile, 'tile');
        void r;
      }
    }
    const bb = [lon - 0.01, lat - 0.01, lon + 0.01, lat + 0.01].join(',');
    call('GET', `${BASE}${layerPath}/features-page?bbox=${bb}&limit=100`, null, Object.assign({ tags: { name: 'features_page' } }, p), stepFeaturesPage, 'features page');
    sleep(rnd(2, 6));
  }
  sleep(rnd(5, 15));
}

export function handleSummary(data) {
  const label = __ENV.LABEL || 'run';
  const dir = __ENV.RESULTS_DIR || '../results';
  const row = (name, key) => {
    const m = data.metrics[key];
    if (!m || !m.values) return null;
    const v = m.values;
    return `| ${name} | ${v.med?.toFixed(0) ?? '-'} | ${v['p(95)']?.toFixed(0) ?? '-'} | ${v['p(99)']?.toFixed(0) ?? '-'} | ${v.max?.toFixed(0) ?? '-'} |`;
  };
  const rows = [
    row('Whole sync pass', 'sync_pass_ms'), row('Field access', 'step_field_access_ms'), row('Delta read', 'step_delta_ms'),
    row('Post points', 'step_feature_post_ms'), row('Presign photo', 'step_presign_ms'), row('Photo upload', 'step_photo_put_ms'),
    row('Register photo', 'step_register_ms'), row('Open map', 'step_map_open_ms'), row('Map tile', 'step_tile_ms'), row('Features page', 'step_features_page_ms'),
  ].filter(Boolean);
  const c = (k) => data.metrics[k]?.values?.count ?? 0;
  const hits = ROUTES.map((r) => {
    const n = c(`throttled_${slug(r)}`);
    const u = data.metrics[`throttled_${slug(r)}_users`]?.values;
    return n > 0 ? `| ${r} | ${n} | ${u?.min ?? '-'} | ${u?.med?.toFixed(0) ?? '-'} |` : null;
  }).filter(Boolean);
  const throttleTable = hits.length
    ? ['', 'Throttled (429) by route', '', '| Route | 429s | Users active at first 429 | Median users active |', '| --- | --- | --- | --- |', ...hits]
    : [];
  const text = [
    `Load test ${label}`,
    '',
    '| Step (ms) | p50 | p95 | p99 | max |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `Points sent: ${c('points_sent')}. Photos sent: ${c('photos_sent')} (${(c('photo_bytes_sent') / 1048576).toFixed(0)} MB). Throttled (429) responses: ${c('throttled_429')}.`,
    `Failed steps: ${((data.metrics.failed_steps?.values?.rate ?? 0) * 100).toFixed(2)} percent. Requests: ${c('http_reqs')}.`,
    ...throttleTable,
    '',
  ].join('\n');
  return { stdout: text, [`${dir}/${label}-summary.md`]: text, [`${dir}/${label}-summary.json`]: JSON.stringify(data, null, 2) };
}
