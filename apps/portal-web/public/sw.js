// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GratisGIS Service Worker
 *
 * Caching strategy:
 *   - Static assets (JS, CSS, fonts, images): Cache-first, no
 *     revalidation (URLs are per deploy). Never applied under /api/.
 *   - GeoJSON feature data (/api/portal/items/:id/geojson and the v3
 *     per-layer /api/portal/items/:id/layers/:key/geojson): Network-first
 *     with cache fallback so maps render offline with the last-seen dataset.
 *     Capped at GEOJSON_CACHE_CAP entries, oldest first; the field page
 *     cache (PAGES_CACHE) is capped the same way at PAGES_CACHE_CAP.
 *   - Tiles (raster XYZ, vector pbf/mvt, WMS GetMap, style.json):
 *     Cache-first in TILES_CACHE (WMS GetMap and item-proxy tiles are
 *     served from cache and refreshed in the background). Passively cached tiles (ordinary map
 *     browsing) are capped at RUNTIME_TILE_CAP entries with oldest-write
 *     eviction; tiles inside a downloaded deployment's bbox are pinned and
 *     never evicted (see "Tile cache cap" below).
 *   - Other portal-api reads (/api/portal/*): Network-first with no offline
 *     fallback (these need fresh auth tokens and change frequently).
 *   - Sign-out: the page posts 'gg:clear-user-caches' and the worker drops
 *     the tile + geojson caches (plus the tile write log), since both hold
 *     auth-gated org data.
 *
 * Offline WRITES, the honest version:
 *   - Field feature edits queue in the 'gratisgis-offline' IndexedDB
 *     (src/lib/offline-store.ts, store 'queue') and are drained in-app by
 *     src/lib/offline-sync.ts from the field runtime and catalog.
 *   - Form submissions queue in the 'gratisgis-forms' IndexedDB
 *     (src/lib/form-offline.ts, store 'submissions') and are drained in-app
 *     by the forms respond page.
 *   - Those in-app drains only run while a tab is open. This worker's
 *     Background Sync handler (the 'sync' event below) is the closed-tab
 *     safety net: pages arm the 'gg-offline-queue' tag on every enqueue and
 *     on load, and when connectivity returns the browser wakes this worker
 *     to replay BOTH queues, even with no tab open. Background Sync is
 *     Chromium-only; on Firefox/Safari the tag registration is silently
 *     skipped and the in-app drains remain the only replay path.
 *   - Both drains can run at once. That is safe by design: this worker
 *     claims rows via atomic IndexedDB status flips and the server is
 *     idempotent (feature inserts carry a client globalId into an
 *     append-only observation log; form submissions upsert on
 *     (formId, clientId)).
 *   - Feature rows belong to the account that captured them. The page
 *     persists the signed-in user's id in the offline DB's 'meta' store
 *     and this worker drains only rows that account owns (plus rows that
 *     predate ownership), so a shared tablet cannot send one person's
 *     captures under whoever signs in next.
 *
 * Versioning: CACHE_VERSION rotates per deploy (see DEPLOY_ID) so
 * stale code is evicted. Tiles and geojson use DATA_CACHE_VERSION and
 * survive deploys. Activate only ever deletes this worker's own caches.
 */

// v6: runtime tile cache is now capped (RUNTIME_TILE_CAP) with
// oldest-write eviction and bbox pinning, and Background Sync replays
// the real offline queues. Rotating the cache names starts the tile
// write log and the tile caches in lockstep from empty, so eviction
// order is accurate from the first entry.
// (v5 widened the geojson cache pattern to the v3 per-layer shape and
// added the sign-out purge. v4 evicted static caches predating
// deploymentId-based asset URLs: Turbopack reuses chunk filenames
// across builds, so the ?dpl= query on asset URLs is what keeps each
// deploy's entries distinct.)
// (v7 stopped caching opaque tile responses. An opaque response hides
// its status, so a 429 from a rate-limiting basemap provider was
// cached as though it were a tile and then served forever by the
// cache-first path: a permanently blank basemap with no network
// requests and no error to see. The bump also evicts entries already
// poisoned that way on devices in the field.)
// (v8 added PAGES_CACHE. An installed PWA opened with no signal
// showed its cached deployments and then dead-ended on every one of
// them: the shell links to /items/<id>/field, a server-rendered route
// that was neither cached nor intercepted, so the tap landed on the
// browser's no-internet page. Offline worked only if the runtime had
// already been loaded in that tab before signal dropped, which is the
// opposite of how a phone in a pocket behaves.)
/**
 * Cache namespace for this deploy.
 *
 * This was a hand-bumped literal, which made every deploy depend on
 * somebody remembering to edit it, and made two other things silently
 * wrong. The worker is served verbatim from /public so there is no
 * build-time injection, and the browser only reinstalls a worker when
 * the SCRIPT BYTES change, so editing anything the worker precaches
 * (the offline shell) never reached installed PWAs unless sw.js
 * happened to change too.
 *
 * The registrar registers `/sw.js?v=<deploymentId>` instead, so the
 * script URL differs every deploy: the browser fetches and installs a
 * new worker, the install step re-runs and re-precaches the shell, and
 * the version below rotates without anyone touching this file. Falls
 * back to the literal when no id is supplied (dev, or a local
 * production build without GG_DEPLOYMENT_ID), which is exactly the
 * old behaviour.
 *
 * The pattern guard keeps a hostile or malformed query out of a cache
 * name; anything unexpected falls back rather than being used.
 */
const DEPLOY_ID = (() => {
  try {
    const v = new URL(self.location.href).searchParams.get('v');
    return v && /^[A-Za-z0-9._-]{1,64}$/.test(v) ? v : null;
  } catch {
    return null;
  }
})();
const CACHE_VERSION = DEPLOY_ID ? `d-${DEPLOY_ID}` : 'v8';
/**
 * Version for the caches that hold DATA rather than code: tiles and
 * the geojson fallback. These used to share CACHE_VERSION, so once
 * that became per-deploy every deploy emptied them on every device,
 * including tiles warmed for a downloaded area that the header says
 * are never evicted. Nothing in them depends on the build, so they
 * keep one name across deploys. Bump this by hand only when the
 * caching rules for those entries change (as v7 did for opaque
 * tiles), which is exactly when the old entries should go.
 */
const DATA_CACHE_VERSION = 'v8';
const STATIC_CACHE = `gratis-static-${CACHE_VERSION}`;
const GEOJSON_CACHE = `gratis-geojson-${DATA_CACHE_VERSION}`;
// Server-rendered HTML for the two navigations the field arc needs
// offline: the catalog at /field and each deployment's runtime at
// /items/<id>/field. Kept apart from STATIC_CACHE because this holds
// AUTHENTICATED, user-specific markup and therefore has to be purged
// on sign-out, which content-addressed assets do not. It stays on the
// per-deploy version on purpose: a cached page points at this deploy's
// JS chunks, which live in STATIC_CACHE and rotate with it, so a page
// kept across a deploy would load with its scripts missing.
const PAGES_CACHE = `gratis-pages-${CACHE_VERSION}`;
// Slice 10: basemap + reference tiles. Keyed separately from static
// assets so the eviction policy can differ (tiles are large and we
// retain them aggressively for offline; static assets churn with
// every deploy and rotate via CACHE_VERSION). Tiles use
// DATA_CACHE_VERSION so a deploy does not throw them away.
const TILES_CACHE = `gratis-tiles-${DATA_CACHE_VERSION}`;
// Bucket for the offline catalog shell at /field. Pre-cached at SW
// install so the back-arrow from a field deployment always lands
// somewhere usable, online or not.
const SHELL_CACHE = `gratis-shell-${CACHE_VERSION}`;
const FIELD_OFFLINE_SHELL = '/field/offline.html';
// Everything the install step pre-caches. One list so the install and
// the page-cache trim below cannot disagree about what must survive.
const PRECACHED_SHELL_PATHS = [FIELD_OFFLINE_SHELL];

// Entry caps for the two network-first caches. Neither had one: every
// geojson layer ever viewed and every field page ever opened stayed
// cached until the next deploy rotated CACHE_VERSION, and on a device
// used across many maps that was the tile cap's headroom, spent on
// bytes nobody would read offline. Trimmed oldest-first after each
// write (trimCache below), which is cheap enough at these sizes to do
// inline rather than through the tile write log.
//
// 200 geojson entries is a couple of hundred distinct layers, far more
// than one device's deployments need and a fraction of what one large
// layer costs. 100 pages is the catalog plus 99 deployment runtimes;
// a device is cached for a handful.
const GEOJSON_CACHE_CAP = 200;
// Set on any response this worker made up or served from cache in
// place of the network. Read by offline-download.ts (lockstep).
const SW_FALLBACK_HEADER = 'x-gg-sw-fallback';
const PAGES_CACHE_CAP = 100;
// A deployment's field runtime, e.g. /items/<uuid>/field. Anchored so
// it cannot match a deeper route that happens to contain the segment.
const FIELD_RUNTIME_PATH = /^\/items\/[^/]+\/field\/?$/;
// Present in the field runtime's HTML only when it was rendered for a
// signed-in user. Lockstep with app/items/[id]/field/page.tsx.
const FIELD_SIGNED_IN_MARKER = 'name="gg-field-signed-in"';

// Detect the Next.js dev server. Dev chunks under /_next/static/ reuse
// filenames across restarts, so cache-first serves up stale JS whose
// module IDs no longer exist in the current webpack runtime, and that
// produces the dreaded `options.factory undefined` crash. Short-
// circuit static asset caching when running on localhost so dev is
// always fresh. The SwRegistrar should prevent this SW from loading
// in dev at all, but this guard handles the case where an older SW
// from a prior session is still running.
//
// Not `.local`: that is the mDNS suffix real LAN installs use (a NAS
// at truenas.local), and treating it as dev turned off static caching
// there, which the offline shell depends on.
const IS_DEV_HOST =
  self.location.hostname === 'localhost' ||
  self.location.hostname === '127.0.0.1' ||
  self.location.hostname.endsWith('.localhost');

// Next.js static assets are served from /_next/static/. NOTE: with
// Turbopack the FILENAMES are reused across builds, so these are only
// safe to cache forever because next.config's deploymentId appends a
// per-deploy ?dpl= query to every asset URL (cache entries are keyed
// by full URL including query).
const STATIC_PATTERNS = [
  /^\/_next\/static\//,
  /^\/fonts\//,
  /\.(?:png|jpg|jpeg|svg|ico|webp|woff2?)$/,
];

// Matches both the legacy item-level shape (/items/:id/geojson) and
// the v3 per-layer shape (/items/:id/layers/:key/geojson) so multi-
// layer data layers get the same offline fallback as legacy items.
const GEOJSON_PATTERN = /\/api\/portal\/items\/[^/]+(?:\/layers\/[^/]+)?\/geojson/;

/**
 * Tile URL patterns. Catches the conventions every basemap provider
 * we ship today follows:
 *
 *   - XYZ raster: ends in /{z}/{x}/{y}.{png|jpg|jpeg|webp}
 *   - Vector tiles: ends in /{z}/{x}/{y}.{pbf|mvt} (with optional
 *     query string for tokens)
 *   - WMS GetMap responses: contain ?REQUEST=GetMap or &REQUEST=GetMap
 *     in the query string. Cache hit rate is low (URLs vary per bbox)
 *     but caching them at all means a worker who pans back over an
 *     area gets it instantly the second time.
 *   - MapLibre style.json fetches: end in /style.json (or are returned
 *     by a style URL), one-shot at runtime startup; caching protects
 *     against a flaky load.
 *
 * We deliberately don't try to cache GeoJSON tiles here; the
 * GEOJSON_PATTERN above already handles our portal's feature endpoints.
 */
const TILE_PATH_PATTERN = /\/\d+\/\d+\/\d+(?:[@.][^/?]*)?(?:\.(?:png|jpe?g|webp|pbf|mvt))?(?:$|\?)/i;
const TILE_QUERY_PATTERN = /[?&]request=getmap\b/i;
const STYLE_JSON_PATTERN = /\/style\.json(?:$|\?)/i;

/**
 * Our own data-layer MVT endpoint. Its path ends in /{z}/{x}/{y}.mvt,
 * so TILE_PATH_PATTERN matches it, and until this exclusion existed
 * those tiles went through the cache-first tile path with no TTL.
 * That is wrong for them in a way it is not for a basemap: the server
 * invalidates data-layer tiles on every write (LISTEN/NOTIFY, v0.9.101)
 * and answers with `Cache-Control: private, max-age=60`, and the
 * cache-first path hid both from every tab. An edit made in one tab
 * never reached the map in another, and each `?refresh=` cache bust
 * the client issued to work around it added one more permanent entry
 * to TILES_CACHE. The field runtime never reads MVT offline (it draws
 * cached GeoJSON), so nothing is lost by letting these fall through
 * to the same-origin branch and the browser's HTTP cache, which does
 * honour the header.
 *
 * Item-proxy basemap tiles (/items/:id/proxy/...) are deliberately NOT
 * excluded: they are somebody else's basemap relayed through us, and
 * the field map needs them offline.
 */
const DATA_LAYER_TILE_PATTERN =
  /^\/api\/(?:portal|public)\/items\/[^/]+\/layers\/[^/]+\/tile\//;

/**
 * Tiles whose content can change while the URL stays the same: WMS
 * GetMap (live overlays such as radar or a layer the team edits) and
 * tiles relayed through an item's proxy. Same reasoning as the data
 * layer exclusion above, but these are still needed offline, so they
 * are served from cache and refreshed in the background instead of
 * being left out.
 */
const PROXY_TILE_PATTERN = /^\/api\/(?:portal|public)\/items\/[^/]+\/proxy\//;
function isRevalidatedTile(url) {
  if (TILE_QUERY_PATTERN.test(url.search)) return true;
  return url.origin === self.location.origin && PROXY_TILE_PATTERN.test(url.pathname);
}

function isTileRequest(url) {
  if (DATA_LAYER_TILE_PATTERN.test(url.pathname)) return false;
  if (TILE_PATH_PATTERN.test(url.pathname)) return true;
  if (TILE_QUERY_PATTERN.test(url.search)) return true;
  if (STYLE_JSON_PATTERN.test(url.pathname)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Lockstep constants: the offline write queues.
// ---------------------------------------------------------------------------
//
// !!! LOCKSTEP WARNING !!!
// A service worker cannot import TypeScript modules, so everything in
// this block is DUPLICATED BY HAND from the main-thread modules that
// own these databases:
//
//   src/lib/offline-store.ts   DB 'gratisgis-offline'
//     - store 'queue'        keyPath [dataCollectionId, id]; fields used
//       here: op, dataLayerId, layerKey, globalId, geometry, properties,
//       queuedAt, syncStatus ('pending'|'syncing'|'synced'|'failed'|
//       'rejected'), lastAttemptAt, retryCount, failure,
//       ownerUserId (absent on rows written before schema v3).
//       `failure` is an OfflineMessage ({code, params}) since schema
//       v4, never a sentence: the row is read back later by somebody
//       else, so the words are chosen at the render site. The codes
//       this worker can write are listed in SW_OFFLINE_MESSAGE_CODES
//       below and pinned against shared-types by sw-contract.spec.ts.
//       'rejected' is terminal and never claimed here; the status
//       table that decides it mirrors shared-types sync-outcome.ts
//       (replayOutcomeForStatus), see replayFeatureRecord below.
//     - store 'deployments'  keyPath dataCollectionId; field used here:
//       bbox [west, south, east, north] (EPSG:4326)
//     - store 'meta'         keyPath key; one row read here, key
//       'identity' with field userId: the portal account this device
//       currently belongs to (schema v3). Written by the page's
//       identity guard on every authenticated load, deleted on
//       sign-out. This worker has no session of its own to ask, so
//       this row is how it knows whose queue rows it may send.
//
//   src/lib/form-offline.ts    DB 'gratisgis-forms'
//     - store 'submissions'  keyPath clientId; fields used here:
//       clientId, formId, schemaVersion, response, capturedAt,
//       status ('queued'|'sending'|'sent'|'failed'), lastError, attempts
//     (form-offline.ts could not take a mirror comment in this change;
//     if you edit that file's schema, update this worker too.)
//
// Replay endpoints are likewise mirrored from src/lib/offline-sync.ts
// (feature queue) and the forms respond page (submissions). If you
// rename a store, change a keyPath, add a status value, or move an
// endpoint, update BOTH sides or background replay will silently stop
// matching the app's queues. There is no build-time injection for this
// file (it is served verbatim from /public), so hand-lockstep it is.
const OFFLINE_DB_NAME = 'gratisgis-offline';
const OFFLINE_QUEUE_STORE = 'queue';
const OFFLINE_DEPLOYMENTS_STORE = 'deployments';
// Files captured in the field and not yet uploaded (schema v2). This
// worker never uploads them: that needs the page's presign + PUT +
// register walk, and replicating a three-step pipeline in a file with
// no typechecking, no linting and no bundling would double the
// lockstep surface for no gain. Same call the forms drain makes. What
// this worker DOES do is leave those features alone, so it cannot
// report a record synced and delete its queue row while the photo
// that record exists to carry is still sitting on the device.
const OFFLINE_BLOBS_STORE = 'blobs';
// Device identity (schema v3). Lockstep with OFFLINE_META_STORE and
// OFFLINE_IDENTITY_KEY in src/lib/offline-store.ts.
const OFFLINE_META_STORE = 'meta';
const OFFLINE_IDENTITY_KEY = 'identity';
const FORMS_DB_NAME = 'gratisgis-forms';
const FORMS_STORE = 'submissions';
// One-shot Background Sync tag. Lockstep with BACKGROUND_SYNC_TAG in
// src/lib/offline-store.ts (armed on enqueue, on form submit, and on
// SW registration).
const SYNC_TAG = 'gg-offline-queue';
// A row claimed ('syncing' / 'sending') this long ago is treated as
// abandoned (page killed mid-drain, worker terminated) and becomes
// claimable again. Two minutes comfortably exceeds one replay fetch.
// MIRROR of QUEUE_CLAIM_STALE_MS in shared-types queue-replay.ts. The
// in-app drain used 60 s here and this worker 120 s, so each could
// steal a row the other had in flight; server-side idempotency
// absorbed the duplicate, which is why the mismatch went unnoticed.
const CLAIM_STALE_MS = 2 * 60 * 1000;
// MIRROR of RETRY_BACKOFF_MS in shared-types queue-replay.ts. Indexed
// by retryCount. Before this existed, retryCount was incremented and
// never read, so a 500 was retried at full speed on every trigger.
const RETRY_BACKOFF_MS = [0, 5000, 15000, 60000, 300000, 900000];

/** MIRROR of queueRetryDelayMs (shared-types queue-replay.ts). */
function queueRetryDelayMs(retryCount) {
  const n = typeof retryCount === 'number' && retryCount > 0 ? retryCount : 0;
  const capped = Math.min(n, RETRY_BACKOFF_MS.length - 1);
  return RETRY_BACKOFF_MS[capped];
}

/** MIRROR of isQueueRowClaimable (shared-types queue-replay.ts).
 *  Background replay is always automatic, so there is no
 *  ignoreBackoff here: only a person pressing "Sync now" in the app
 *  skips the ladder. */
function isQueueRowClaimable(row, nowMs) {
  if (row.syncStatus === 'rejected' || row.syncStatus === 'synced') {
    return false;
  }
  if (row.syncStatus === 'syncing') {
    const at = row.lastAttemptAt ? Date.parse(row.lastAttemptAt) : NaN;
    if (isFinite(at) && nowMs - at < CLAIM_STALE_MS) return false;
    return true;
  }
  const delay = queueRetryDelayMs(row.retryCount);
  if (delay === 0) return true;
  const at = row.lastAttemptAt ? Date.parse(row.lastAttemptAt) : NaN;
  if (!isFinite(at)) return true;
  return nowMs - at >= delay;
}

/**
 * MIRROR of isQueueRowOwnedBy (shared-types queue-replay.ts).
 *
 * The queue survives sign-out on purpose, which used to mean whoever
 * signed in next replayed it under THEIR cookies and the server stamped
 * submitted_by from the caller. A row now records who captured it and
 * this worker sends only rows that belong to the identity the device
 * currently holds. A row with no owner predates ownership and drains
 * under whoever is current; with no identity at all only those legacy
 * rows are visible, so an owned row is never sent under the wrong
 * account or under no account.
 */
function isQueueRowOwnedBy(row, currentUserId) {
  if (row.ownerUserId === undefined) return true;
  return currentUserId !== null && row.ownerUserId === currentUserId;
}

/**
 * MIRROR of queueChainHeads (shared-types queue-replay.ts).
 *
 * The queue keys rows by an OPERATION id, so one feature can have
 * several outstanding edits. Take only each feature's oldest row, and
 * only when that row is itself claimable: if a feature's oldest row is
 * parked ('rejected') or in flight ('syncing' and fresh), skip the
 * feature entirely. Replaying a later row instead would PATCH a
 * feature whose insert has not landed, take a 404, and park a second
 * row, turning one refusal into every subsequent edit being lost.
 */
function chainHeads(rows, nowMs) {
  const oldest = new Map();
  for (const row of rows) {
    const key = row.dataLayerId + ' ' + row.layerKey + ' ' + row.globalId;
    const held = oldest.get(key);
    if (!held || String(row.queuedAt).localeCompare(String(held.queuedAt)) < 0) {
      oldest.set(key, row);
    }
  }
  return Array.from(oldest.values())
    .filter((row) => isQueueRowClaimable(row, nowMs))
    .sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt)));
}

// ---------------------------------------------------------------------------
// Tile cache cap constants.
// ---------------------------------------------------------------------------

// Cap on PASSIVELY cached tiles (ordinary map browsing). Explicitly
// downloaded offline areas are budgeted separately: the tile warmer
// (src/lib/offline-tile-warmer.ts) allows up to 200k tiles per
// download, and those land in this same cache because the warmer just
// calls fetch() and this worker does the caching. We therefore cannot
// cap by total count; instead, tiles inside a cached deployment's
// bbox are PINNED (exempt from eviction) and only unpinned tiles
// count against this cap. 4000 tiles is roughly 100 MB at the
// warmer's ~25 KB/tile estimate: about a metro area of casual z12-z16
// panning, and only ~2% of the 200k explicit-download budget, so
// incidental browsing can no longer crowd out deliberate downloads
// under the origin's storage quota.
const RUNTIME_TILE_CAP = 4000;
// Tiles written less than this long ago are never evicted. This is
// the guard for the window DURING an offline-area download: the
// deployment manifest (and so its pinning bbox) is only written to
// IndexedDB AFTER tile warming finishes, so without a grace period a
// sweep could evict the first tiles of a large in-progress download.
// Six hours exceeds any plausible warm pass (200k tiles at even 10
// tiles/second is ~5.5 h) while still letting an abandoned partial
// download become reclaimable the same day.
const TILE_WRITE_GRACE_MS = 6 * 60 * 60 * 1000;
// Sweeps are O(cache size), so run at most one per minute per worker
// lifetime. Overshoot between sweeps is bounded by write rate and is
// harmless (tile puts already swallow quota errors).
const TILE_SWEEP_MIN_INTERVAL_MS = 60 * 1000;
// SW-owned metadata DB. Safe for this worker to create (unlike the
// app's DBs above, nothing else opens it with a competing schema).
// 'tileWrites' records {url, writtenAt} per cached tile because the
// Cache API keeps no timestamps.
const SW_META_DB = 'gratis-sw-meta';
const SW_META_VERSION = 1;
const TILE_WRITES_STORE = 'tileWrites';

let lastTileSweepAt = 0;
// What the last full scan learned: how many entries were pinned, and
// when. A device with a downloaded area holds far more than
// RUNTIME_TILE_CAP pinned tiles, so the plain size check never took
// the fast path and every sweep walked the whole cache plus two
// IndexedDB reads. Pinned tiles do not count toward the cap, so while
// (total - pinned) stays under it there is nothing to evict. The
// count goes stale when a deployment is removed (its tiles stop being
// pinned), so a full scan still runs at least every
// TILE_FULL_SCAN_MAX_AGE_MS, and always on a forced sweep.
let lastPinnedCount = 0;
let lastFullScanAt = 0;
const TILE_FULL_SCAN_MAX_AGE_MS = 30 * 60 * 1000;

// -------------------------------------------------------------------------
// Install: pre-cache the field offline shell so the back arrow from
// a field deployment always lands on something usable, even when
// offline. Other static assets are populated lazily via cacheFirst.
// -------------------------------------------------------------------------
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      // cache.addAll bails the whole install if any URL fails. The
      // offline shell is a single static file so this is fine; if
      // it's missing the install fails fast and the SW falls back
      // to the previous version.
      cache.addAll(PRECACHED_SHELL_PATHS).catch(() => {
        // Best-effort: don't kill SW install if the shell fetch
        // fails (dev mode 404, etc). The fallback handler below
        // tries to read it anyway; worst case the user sees the
        // browser's offline screen.
      }),
    ),
  );
  // Skip waiting so the new SW activates immediately on the next navigate.
  self.skipWaiting();
});

// -------------------------------------------------------------------------
// Activate: clean up old caches, then reconcile the tile write log.
// -------------------------------------------------------------------------
/**
 * True for a cache this worker created under some version. Activate
 * deletes only these. It used to delete every cache it did not name,
 * which included caches the page owns, such as the downloaded offline
 * basemap archive (gratis-offline-basemap-v1, see offline-basemap.ts).
 */
const OWN_CACHE_PATTERN = /^gratis-(?:static|geojson|pages|tiles|shell)-/;
function isOwnCacheName(name) {
  return OWN_CACHE_PATTERN.test(name);
}

self.addEventListener('activate', (event) => {
  const keep = new Set([
    STATIC_CACHE,
    GEOJSON_CACHE,
    TILES_CACHE,
    SHELL_CACHE,
    PAGES_CACHE,
  ]);
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => isOwnCacheName(k) && !keep.has(k))
          .map((k) => caches.delete(k)),
      ),
    )
      .then(() => self.clients.claim())
      .then(() =>
        // Housekeeping after the version rotation: run one forced
        // sweep (covers deployments deleted while an old SW was in
        // charge) and drop tile write log rows whose cache entry no
        // longer exists (the log DB is not version-suffixed, so it
        // survives rotations that empty the tiles cache).
        sweepTileCache(true)
          .then(() => pruneTileWriteLog())
          .catch(() => {}),
      ),
  );
});

// -------------------------------------------------------------------------
// Fetch: intercept and apply caching strategy.
// -------------------------------------------------------------------------
self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Nothing below caches or falls back for a write. Every strategy
  // here is GET-shaped (cache.put refuses other methods anyway), and
  // the queue replays that DO carry POST/PATCH/DELETE run from the
  // 'sync' handler, not through this interception. Returning early
  // keeps a mutation from ever being matched against a cache by a
  // pattern that happens to fit its URL.
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // Tile caching applies to BOTH same-origin and cross-origin
  // requests. Most basemap providers (OSM, Carto, vector tile
  // services) are cross-origin; if we filtered to same-origin we'd
  // never cache the actual tiles a worker needs offline. We're
  // permissive here on purpose; the URL pattern is restrictive
  // enough that we don't accidentally cache other people's APIs.
  if (isTileRequest(url)) {
    event.respondWith(tileCacheFirst(request));
    return;
  }

  // Only intercept same-origin requests beyond this point. Third-
  // party fetches that aren't tiles (auth flows, telemetry, etc.)
  // pass through unmodified.
  if (url.origin !== self.location.origin) return;

  // Field catalog navigation. The /field page is server-rendered
  // and needs network + auth to load, so without a fallback the
  // back arrow from an offline field deployment lands on a
  // browser "no internet" page. Network-first, fallback to the
  // pre-cached static shell at /field/offline.html. The shell
  // hydrates from IndexedDB so the user sees their cached
  // deployments and can re-enter one.
  // (`url.pathname` never contains a query string, so the old
  // `startsWith('/field?')` arm here could not match anything.)
  if (
    request.mode === 'navigate' &&
    (url.pathname === '/field' || url.pathname === '/field/')
  ) {
    event.respondWith(fieldNavigateWithFallback(request));
    return;
  }

  // A deployment's field runtime. Server-rendered, so without this it
  // is unreachable on a cold offline launch and every row in the
  // offline shell dead-ends. Network-first (the live page always wins
  // when there is signal), then the last good copy of THIS deployment,
  // then the shell so the user at least lands back on their list.
  if (request.mode === 'navigate' && FIELD_RUNTIME_PATH.test(url.pathname)) {
    event.respondWith(fieldRuntimeNavigate(request));
    return;
  }

  // GeoJSON: network-first with cache fallback (enables offline map rendering).
  if (GEOJSON_PATTERN.test(url.pathname)) {
    event.respondWith(
      networkFirstWithCache(request, GEOJSON_CACHE, GEOJSON_CACHE_CAP),
    );
    return;
  }

  // Static assets: cache-first in prod (content-addressed), pass-through
  // in dev (chunk filenames aren't stable across dev server restarts).
  // Never under /api/: the extension pattern also matches API routes
  // such as /api/portal/items/:id/thumbnail.svg, which are access
  // checked per user. Kept in STATIC_CACHE they were served to the
  // next person on the device after sign-out, because the sign-out
  // purge leaves static assets alone.
  if (
    !url.pathname.startsWith('/api/') &&
    STATIC_PATTERNS.some((p) => p.test(url.pathname))
  ) {
    if (IS_DEV_HOST) return;
    event.respondWith(cacheFirst(request, STATIC_CACHE));
    return;
  }

  // Everything else: pass through to the network. This includes auth
  // flows and the other portal-api reads, which must be fresh. (API
  // mutations never get this far; see the method check at the top.)
});

/**
 * Listen for cache-management messages from the main thread. The
 * tile-warmer module fires these during offline area downloads so
 * the SW can confirm pre-fetches landed and report progress.
 */
self.addEventListener('message', (event) => {
  // Reject cross-origin messages. Pages on a different origin shouldn't
  // be able to drive cache-management actions on our SW.  Browsers
  // already scope a SW to its registering origin, but a defensive
  // origin compare keeps a misbehaving extension / nested iframe from
  // sneaking in (CodeQL js/missing-origin-check).
  if (event.origin && event.origin !== self.location.origin) return;
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'tile-cache-stats') {
    void tileCacheStats().then((stats) => {
      event.ports[0]?.postMessage(stats);
    });
    return;
  }
  if (data.type === 'tile-cache-clear') {
    // "Free up space" action. Clear the write log with the cache so
    // the two never disagree about what exists.
    void caches.delete(TILES_CACHE)
      .then(() => clearTileWriteLog())
      .then(() => {
        event.ports[0]?.postMessage({ ok: true });
      });
    return;
  }
  if (data.type === 'gg:clear-user-caches') {
    // Sign-out hook. The tile, geojson and page caches hold auth-gated
    // responses (MVT tiles, per-layer geojson, server-rendered HTML)
    // fetched with the departing user's session; left in place, the
    // next person on a shared machine could read that org data
    // straight out of cache without ever signing in. The tile write
    // log goes too: its URLs can embed provider tokens and org
    // endpoints. Static assets and the offline shell carry no user
    // data, so they survive. The sender waits for the ack (with a
    // timeout) before navigating to Keycloak.
    void Promise.all([
      caches.delete(TILES_CACHE),
      caches.delete(GEOJSON_CACHE),
      caches.delete(PAGES_CACHE),
      clearTileWriteLog(),
    ]).then(() => {
      event.ports[0]?.postMessage({ ok: true });
    });
    return;
  }
});

// -------------------------------------------------------------------------
// Background Sync: replay the offline write queues after the tab closed.
//
// The in-app drains (src/lib/offline-sync.ts for feature edits, the
// forms respond page for submissions) are the primary path and give
// the user live feedback. This handler exists for the field worker
// who captures data offline, closes the tab, and walks back into
// coverage: the browser wakes this worker and the queues replay with
// no page open. Cookies flow on same-origin SW fetches, so the
// replays authenticate exactly like the in-app drains.
//
// Race tolerance (both drains can run at once):
//   1. Claim flags. Each row is claimed by flipping its status
//      ('syncing' / 'sending') inside a single readwrite IndexedDB
//      transaction, so two concurrent SW drains can never double-take
//      a row, and this worker skips rows the page recently claimed.
//      The feature drain in the app claims atomically too now, and
//      both read one shared claim window, so that window is closed.
//      (The forms drain still lists non-atomically.)
//   2. Server idempotency closes that window. Feature inserts carry
//      the client-generated globalId into an append-only observation
//      log whose reads collapse to one feature per entity; updates
//      and deletes append observations and converge; DELETE 404 and
//      insert 409 are treated as already-done. Form submissions
//      upsert server-side on (formId, clientId), so a duplicate POST
//      is a no-op that returns success.
// -------------------------------------------------------------------------

self.addEventListener('sync', (event) => {
  if (event.tag !== SYNC_TAG) return;
  event.waitUntil(
    Promise.all([drainFeatureQueue(), drainFormsQueue()]).then(([a, b]) => {
      // Rejecting waitUntil tells the browser to re-fire this sync
      // later with its own backoff schedule. That is the retry timer
      // for rows that failed at the NETWORK level (still offline or
      // flapping at the edge of coverage). HTTP-level failures are
      // recorded on the row and do not reject: retrying a 4xx/5xx
      // without user action would burn the browser's limited retry
      // budget for nothing.
      if (a.retry || b.retry) {
        throw new Error('offline queue replay incomplete; browser will retry');
      }
    }),
  );
});

/**
 * Open one of the APP'S databases without ever creating it. Opening a
 * DB that does not exist yet would mint an empty version-1 database;
 * the page's own open(name, version) would then skip onupgradeneeded
 * and find no object stores, bricking the app's offline layer. So we
 * only open when indexedDB.databases() confirms existence. That API
 * ships everywhere Background Sync does (Chromium) plus modern
 * Firefox/Safari; where it is missing we behave as if the DB were
 * absent, which just means no background replay / no pinning there.
 * The versionless open also never up- or downgrades, so a future
 * SCHEMA_VERSION bump in offline-store.ts cannot make this worker
 * throw VersionError.
 */
async function openAppDbIfExists(name) {
  if (typeof indexedDB.databases !== 'function') return null;
  const dbs = await indexedDB.databases().catch(() => null);
  if (!dbs || !dbs.some((d) => d && d.name === name)) return null;
  return new Promise((resolve) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

/** Promisify an IDBRequest. */
function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IDB request failed'));
  });
}

/** getAll from a store, or [] when the store is missing. */
function idbGetAll(db, storeName) {
  if (!db.objectStoreNames.contains(storeName)) return Promise.resolve([]);
  return idbRequest(
    db.transaction(storeName, 'readonly').objectStore(storeName).getAll(),
  );
}

/**
 * MIRROR of getOfflineIdentity (src/lib/offline-store.ts): the portal
 * user id this device currently belongs to, or null. Null when the
 * store predates schema v3 (the page has not opened the database since
 * the upgrade), when nobody has signed in since it was created, or
 * when sign-out cleared it. In every one of those cases only legacy
 * rows may be sent, which is what isQueueRowOwnedBy(row, null) yields.
 */
async function readOfflineIdentity(db) {
  if (!db.objectStoreNames.contains(OFFLINE_META_STORE)) return null;
  try {
    const row = await idbRequest(
      db
        .transaction(OFFLINE_META_STORE, 'readonly')
        .objectStore(OFFLINE_META_STORE)
        .get(OFFLINE_IDENTITY_KEY),
    );
    return row && typeof row.userId === 'string' && row.userId
      ? row.userId
      : null;
  } catch {
    return null;
  }
}

/** put, resolved on transaction completion. */
function idbPut(db, storeName, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IDB put failed'));
    tx.onabort = () => reject(tx.error || new Error('IDB put aborted'));
  });
}

/** delete, resolved on transaction completion. */
function idbDelete(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IDB delete failed'));
    tx.onabort = () => reject(tx.error || new Error('IDB delete aborted'));
  });
}

/**
 * Atomically claim a queue row: re-read it and flip its status inside
 * ONE readwrite transaction. IndexedDB serialises readwrite
 * transactions on a store, so of two concurrent claimants exactly one
 * sees the row in a claimable state. Returns the claimed row, or null
 * when the row is gone or someone else claimed it first.
 */
function claimRow(db, storeName, key, canClaim, patch) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const get = store.get(key);
    let claimed = null;
    get.onsuccess = () => {
      const row = get.result;
      if (!row || !canClaim(row)) return; // lost the race; tx completes empty
      claimed = Object.assign({}, row, patch);
      store.put(claimed); // same transaction: read-modify-write is atomic
    };
    get.onerror = () => reject(get.error || new Error('claim get failed'));
    tx.oncomplete = () => resolve(claimed);
    tx.onerror = () => reject(tx.error || new Error('claim tx failed'));
    tx.onabort = () => resolve(null);
  });
}

/**
 * Replay one feature-queue record against the live API. Mirrors
 * src/lib/offline-sync.ts replayRecord (lockstep!): same endpoints,
 * same bodies, same checkOnly dry-run before update/delete, same
 * 404-on-delete forgiveness. Returns 'done' on success, {reason} on
 * an HTTP rejection, and THROWS only when fetch itself fails (i.e. we
 * are still offline), which the caller turns into "leave the row
 * pending and let the browser re-fire the sync".
 */
/**
 * MIRROR of isOwnEditEcho in packages/shared-types/src/sync-outcome.ts:
 * whether a 409 on a replayed update is this device's own earlier
 * write whose response was lost (the server's `current` already holds
 * every queued value, ignoring `_` keys, and the queued geometry).
 */
const ECHO_COORD_TOLERANCE = 1e-8;
function echoSameValue(a, b, coords) {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (typeof a === 'number' && typeof b === 'number') {
    return coords ? Math.abs(a - b) <= ECHO_COORD_TOLERANCE : a === b;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return a === b;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => echoSameValue(v, b[i], coords));
  }
  const keys = new Set(Object.keys(a).concat(Object.keys(b)));
  for (const k of keys) {
    if (!echoSameValue(a[k], b[k], coords)) return false;
  }
  return true;
}
function isOwnEditEcho(edit, current) {
  if (edit.op !== 'update' || !current) return false;
  const now = current.properties || {};
  const props = edit.properties || {};
  for (const key of Object.keys(props)) {
    if (key.startsWith('_')) continue;
    if (!echoSameValue(props[key], now[key], false)) return false;
  }
  if (edit.geometry !== null && edit.geometry !== undefined) {
    if (!echoSameValue(edit.geometry, current.geometry || null, true)) return false;
  }
  return true;
}

/** True when `res` is a 409 whose `current` is the queued update. */
async function isEchoConflict(res, r) {
  if (res.status !== 409) return false;
  try {
    const body = await res.clone().json();
    return isOwnEditEcho(
      { op: 'update', geometry: r.geometry, properties: r.properties },
      body && body.current ? body.current : null,
    );
  } catch {
    return false;
  }
}

/**
 * MIRROR of rebaseFeatureHead in src/lib/offline-store.ts, queue half:
 * after an update lands, the same account's pending rows of that
 * feature queued AFTER it move to the new head. Another account's row,
 * or an earlier one, keeps its base so it still gets a 409 instead of
 * overwriting this write. The cached feature copy is refreshed by the
 * page's next delta.
 */
async function rebaseQueuedRows(db, r, head) {
  const rows = await idbGetAll(db, OFFLINE_QUEUE_STORE).catch(() => []);
  for (const row of rows) {
    if (
      row.id !== r.id &&
      r.ownerUserId !== undefined &&
      row.ownerUserId === r.ownerUserId &&
      row.queuedAt > r.queuedAt &&
      row.dataCollectionId === r.dataCollectionId &&
      row.globalId === r.globalId &&
      row.dataLayerId === r.dataLayerId &&
      row.layerKey === r.layerKey &&
      row.baseObservationId !== undefined &&
      (row.syncStatus === 'pending' || row.syncStatus === 'failed')
    ) {
      await idbPut(
        db,
        OFFLINE_QUEUE_STORE,
        Object.assign({}, row, { baseObservationId: head }),
      ).catch(() => {});
    }
  }
}

async function replayFeatureRecord(r, db) {
  const layerPath =
    '/api/portal/items/' +
    r.dataLayerId +
    '/layers/' +
    encodeURIComponent(r.layerKey) +
    '/features';
  let res;
  if (r.op === 'insert') {
    // POST has no checkOnly on the API; creates go straight through.
    // The data collection header mirrors offline-sync.ts: it lets the
    // API notify the deployment owner, as the online add does.
    res = await fetch(layerPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-data-collection-id': r.dataCollectionId,
        'x-gratis-offline-replay': '1',
      },
      body: JSON.stringify({
        features: [
          {
            globalId: r.globalId,
            geometry: r.geometry,
            properties: r.properties || {},
          },
        ],
      }),
    });
  } else if (r.op === 'update') {
    // baseObservationId rides on both requests so a stale edit gets a
    // 409 instead of last writer wins. LOCKSTEP with offline-sync.ts.
    const patchBody = Object.assign(
      { properties: r.properties || {} },
      r.geometry !== null && r.geometry !== undefined
        ? { geometry: r.geometry }
        : {},
      r.baseObservationId ? { baseObservationId: r.baseObservationId } : {},
    );
    const checkRes = await fetch(layerPath + '/' + r.globalId, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-gratis-offline-replay': '1' },
      body: JSON.stringify(Object.assign({}, patchBody, { checkOnly: true })),
    });
    if (await isEchoConflict(checkRes, r)) return 'done';
    const checkOutcome = replayOutcomeForStatus(checkRes.status, r.op, await errorCodeOf(checkRes));
    if (checkOutcome !== 'done') {
      const checkBody = await checkRes.text().catch(() => '');
      return {
        terminal: checkOutcome === 'rejected',
        reason: messageFromBody(checkBody, checkRes.status),
      };
    }
    res = await fetch(layerPath + '/' + r.globalId, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-gratis-offline-replay': '1' },
      body: JSON.stringify(patchBody),
    });
    if (await isEchoConflict(res, r)) return 'done';
    if (res.ok && db) {
      try {
        const written = await res.clone().json();
        const head = written && written.properties && written.properties._observation_id;
        if (typeof head === 'string' && head) await rebaseQueuedRows(db, r, head);
      } catch {
        // No body to read; the next edit may park as a conflict.
      }
    }
  } else if (r.op === 'delete') {
    const deleteBody = r.baseObservationId
      ? { baseObservationId: r.baseObservationId }
      : {};
    const checkRes = await fetch(layerPath + '/' + r.globalId, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-gratis-offline-replay': '1' },
      body: JSON.stringify(Object.assign({}, deleteBody, { checkOnly: true })),
    });
    const checkOutcome = replayOutcomeForStatus(checkRes.status, r.op, await errorCodeOf(checkRes));
    if (checkOutcome !== 'done') {
      const checkBody = await checkRes.text().catch(() => '');
      return {
        terminal: checkOutcome === 'rejected',
        reason: messageFromBody(checkBody, checkRes.status),
      };
    }
    res = await fetch(
      layerPath + '/' + r.globalId,
      r.baseObservationId
        ? {
            method: 'DELETE',
            headers: { 'content-type': 'application/json', 'x-gratis-offline-replay': '1' },
            body: JSON.stringify(deleteBody),
          }
        : { method: 'DELETE' },
    );
  } else {
    // Only a row written by a newer client can get here; retrying
    // cannot teach this worker a new op.
    return {
      terminal: true,
      reason: { code: 'sync.unknownOp', params: { op: String(r.op) } },
    };
  }
  const outcome = replayOutcomeForStatus(res.status, r.op, await errorCodeOf(res));
  if (outcome === 'done') return 'done';
  const body = await res.text().catch(() => '');
  return {
    terminal: outcome === 'rejected',
    reason: messageFromBody(body, res.status),
  };
}

/**
 * MIRROR of SW_OFFLINE_MESSAGE_CODES in
 * packages/shared-types/src/offline-message.ts: every code this worker
 * can write onto a queue row. It is a subset, because the worker
 * replays feature edits only (it cannot run the presign + PUT +
 * register walk) and has no download manager.
 *
 * A code written here that the renderer does not know shows a field
 * worker a fallback line instead of the reason their edit was refused,
 * which is why sw-contract.spec.ts compares the two lists rather than
 * trusting this comment.
 */
const SW_OFFLINE_MESSAGE_CODES = [
  'sync.requestFailed',
  'sync.serverRefused',
  'sync.serverRefusedWithStatus',
  'sync.unknownOp',
];

/**
 * MIRROR of src/lib/api-error.ts parseApiErrorDetail plus the mapping
 * offline-sync.ts does with it, for a body already read as text.
 *
 * portal-api refuses a write in two shapes: a service check throws
 * `{message: string}`, already a sentence naming the field, and Nest's
 * ValidationPipe throws `{message: string[]}`, one entry per
 * constraint. This used to store the raw JSON envelope, so a row parked
 * by the background drain showed
 * `{"statusCode":400,"message":"Depth is a number field..."}` on the
 * sync screen while the same refusal via the in-app drain showed the
 * sentence.
 *
 * Returns an OfflineMessage rather than a string (schema v4). The
 * server's own sentence rides through as `serverMessage`: the server
 * chose those words and no client can translate them. A non-JSON body
 * is carried only when it is short and not an HTML error page, and
 * everything else falls back to the status code alone.
 */
function messageFromBody(text, status) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  const statusOnly = { code: 'sync.requestFailed', params: { status: status } };
  if (!trimmed) return statusOnly;
  try {
    const parsed = JSON.parse(trimmed);
    const message = parsed && typeof parsed === 'object' ? parsed.message : undefined;
    if (Array.isArray(message)) {
      const lines = message.filter((m) => typeof m === 'string' && m.length > 0);
      if (lines.length > 0) {
        return {
          code: 'sync.serverRefused',
          params: { serverMessage: lines.join(' ') },
        };
      }
    } else if (typeof message === 'string' && message) {
      return { code: 'sync.serverRefused', params: { serverMessage: message } };
    }
    return statusOnly;
  } catch {
    return trimmed.length <= 300 && !trimmed.startsWith('<')
      ? {
          code: 'sync.serverRefusedWithStatus',
          params: { serverMessage: trimmed, status: status },
        }
      : statusOnly;
  }
}

/** The `code` of a JSON error response, or null. Reads a clone. */
async function errorCodeOf(res) {
  if (res.status !== 403) return null;
  try {
    const body = await res.clone().json();
    return body && typeof body.code === 'string' ? body.code : null;
  } catch (_) {
    return null;
  }
}

/**
 * MIRROR of packages/shared-types/src/sync-outcome.ts
 * replayOutcomeForStatus. A 2xx is done; a 404 on delete is done (the
 * feature is already gone); 401/408/425/429 and anything 5xx or
 * unexpected stay retryable; every other 4xx is a deterministic
 * refusal and parks the row as 'rejected'. Change both together.
 */
function replayOutcomeForStatus(status, op, code) {
  if (status >= 200 && status < 300) return 'done';
  // A 403 that names the org's state (read-only, suspended) is not about
  // this edit: keep the row on the device and retry later.
  if (
    status === 403 &&
    (code === 'org_read_only' || code === 'org_suspended' || code === 'org_unavailable')
  ) {
    return 'retry';
  }
  if (op === 'delete' && status === 404) return 'done';
  if (status >= 400 && status < 500) {
    return status === 401 || status === 408 || status === 425 || status === 429
      ? 'retry'
      : 'rejected';
  }
  return 'retry';
}

/**
 * Drain the feature-edit queue ('gratisgis-offline' / 'queue') with
 * the same bookkeeping the in-app drain (offline-sync.ts) uses:
 * success deletes the row, a transient HTTP failure keeps it as
 * 'failed' with a structured `failure` and an incremented retryCount, a
 * deterministic refusal parks it as 'rejected' (never claimed again
 * here; the runtime offers retry or discard), and a network failure
 * leaves it 'pending' for the browser's sync retry. Also reclaims
 * rows stranded in 'syncing' by a page that died mid-drain (the
 * in-app drain never re-lists those, so before this handler they
 * were stuck forever).
 *
 * Features with a file still waiting to upload are SKIPPED and left
 * for the in-app drain, exactly as the forms drain skips submissions
 * with pending attachments and for the same reason.
 *
 * Rows are sent only under the account that captured them. The worker
 * has no session of its own; it reads the device identity the page
 * persisted and drops every row owned by anybody else BEFORE picking
 * chain heads, so a foreign row is never a head, never claimed and
 * never counted, and the claim predicate re-checks ownership on the
 * re-read. Same rule as offline-sync.ts (isQueueRowOwnedBy).
 */
async function drainFeatureQueue() {
  const db = await openAppDbIfExists(OFFLINE_DB_NAME);
  if (!db) return { retry: false };
  try {
    const identity = await readOfflineIdentity(db);
    const allRows = await idbGetAll(db, OFFLINE_QUEUE_STORE).catch(() => []);
    const rows = allRows.filter((r) => isQueueRowOwnedBy(r, identity));
    const now = Date.now();
    const canClaim = (r) =>
      isQueueRowOwnedBy(r, identity) && isQueueRowClaimable(r, Date.now());
    // Features that still owe a file upload. Reading only the key
    // fields would be nicer, but getAll on this store materialises the
    // Blobs; the store is small (a handful of photos at a time) and
    // this runs once per drain, so it is affordable. If that stops
    // being true, add a keys-only index rather than dropping the
    // check: skipping the check is how a record gets marked synced
    // while its photograph is still on the phone.
    //
    // Deliberately NOT filtered by owner. "Owes a file" is a fact about
    // the FEATURE, and the in-app drain is the only path that uploads
    // files at all, so a row whose feature has anybody's photo waiting
    // is left for the page whatever account took the photo.
    const blobs = await idbGetAll(db, OFFLINE_BLOBS_STORE).catch(() => []);
    const owesUpload = new Set(
      blobs.map((b) => b.dataLayerId + ' ' + b.layerKey + ' ' + b.globalId),
    );
    // One row per feature (its oldest claimable one), in capture
    // order. Same rule as the in-app drain.
    // A row whose properties still embed a pending form attachment (a
    // photo or signature answer saved as { dataUrl } offline) is left
    // for the page too: the in-app replay uploads those first
    // (offline-sync.ts uploadPendingInProperties), and sending it from
    // here would store the image as base64 in the feature.
    const todo = chainHeads(rows, now).filter(
      (r) =>
        !owesUpload.has(r.dataLayerId + ' ' + r.layerKey + ' ' + r.globalId) &&
        !responseHasPendingAttachment(r.properties) &&
        // Photos that follow a record that has landed: the page uploads them.
        !r.photosOnly,
    );
    let retry = false;
    for (const record of todo) {
      const key = [record.dataCollectionId, record.id];
      let claimed = null;
      // The row as the claim re-read it, before the claim changed it.
      // `record` is the copy listed before the loop, and an edit saved
      // since then may have been folded into the row. Everything below
      // uses the re-read row so that newer edit is the one sent and the
      // one written back. Mirrors syncQueue in offline-sync.ts.
      let preClaim = null;
      const claimThis = (r) => {
        const ok = canClaim(r);
        if (ok) preClaim = r;
        return ok;
      };
      try {
        claimed = await claimRow(db, OFFLINE_QUEUE_STORE, key, claimThis, {
          syncStatus: 'syncing',
          lastAttemptAt: new Date().toISOString(),
          // Mirrors claimQueueRow: the request may reach the server
          // from here on, so this row is never folded into again.
          mayHaveReachedServer: true,
        });
      } catch {
        retry = true;
        continue;
      }
      if (!claimed || !preClaim) continue; // another drain took it
      if (responseHasPendingAttachment(claimed.properties)) {
        // The folded edit added a form photo or signature that is not
        // uploaded yet. That is the page's job (see the filter above),
        // so hand the row back untouched.
        await idbPut(db, OFFLINE_QUEUE_STORE, preClaim).catch(() => {});
        continue;
      }
      try {
        const outcome = await replayFeatureRecord(claimed, db);
        if (outcome === 'done') {
          await idbDelete(db, OFFLINE_QUEUE_STORE, key);
        } else {
          await idbPut(
            db,
            OFFLINE_QUEUE_STORE,
            Object.assign({}, claimed, {
              syncStatus: outcome.terminal ? 'rejected' : 'failed',
              failure: outcome.reason,
              retryCount: (claimed.retryCount || 0) + 1,
            }),
          );
        }
      } catch {
        // fetch itself threw: still offline / flaky. That is not the
        // row's fault, so restore the PRE-CLAIM row (`preClaim`, not
        // `claimed`): the claim stamped a fresh lastAttemptAt, and
        // writing that back would charge the outage to the backoff
        // ladder and make a worker who has just walked back into
        // signal wait for data they can see is queued. Same rule as
        // the in-app drain in offline-sync.ts. Then ask the browser
        // to re-fire the sync.
        await idbPut(
          db,
          OFFLINE_QUEUE_STORE,
          Object.assign({}, preClaim, {
            syncStatus: preClaim.syncStatus === 'failed' ? 'failed' : 'pending',
            mayHaveReachedServer: true,
          }),
        ).catch(() => {});
        retry = true;
      }
    }
    return { retry };
  } finally {
    db.close();
  }
}

/**
 * True when a form response still embeds an offline-captured
 * attachment (duck-typed exactly like form-attachment-upload.ts's
 * isPending: has a dataUrl string and no url string).
 */
function responseHasPendingAttachment(node) {
  if (node === null || typeof node !== 'object') return false;
  if (typeof node.dataUrl === 'string' && typeof node.url !== 'string') {
    return true;
  }
  if (Array.isArray(node)) return node.some(responseHasPendingAttachment);
  return Object.keys(node).some((k) => responseHasPendingAttachment(node[k]));
}

/**
 * True when a queued form response still holds the device's copy of an
 * attachment's bytes (any dataUrl). The page's outbox drain keeps the
 * bytes next to an uploaded url until the POST succeeds
 * (uploadQueuedAttachments in form-attachment-upload.ts) and strips
 * them from what it sends. This worker does not strip, so it leaves
 * every such row to the page; posting it as stored would send the
 * bytes inline.
 */
function responseKeepsAttachmentBytes(node) {
  if (node === null || typeof node !== 'object') return false;
  if (typeof node.dataUrl === 'string') return true;
  if (Array.isArray(node)) return node.some(responseKeepsAttachmentBytes);
  return Object.keys(node).some((k) => responseKeepsAttachmentBytes(node[k]));
}

/**
 * MIRROR of sendableOffset (src/lib/form-offline.ts): the capture
 * offset goes out only as a whole number of minutes within +/-14 hours.
 */
function sendableOffset(row) {
  const n = row.utcOffsetMinutes;
  return typeof n === 'number' && Number.isInteger(n) && Math.abs(n) <= 840
    ? { utcOffsetMinutes: n }
    : {};
}

/**
 * MIRROR of failureWasNotARefusal (src/lib/form-offline.ts): a stored
 * failure whose reason is a 401, 408, 429 or 5xx status, or exactly a
 * browser's "no answer" message, was not a refusal and may be sent
 * again. A real refusal (a 4xx with a reason) is never claimed here.
 */
function failureWasNotARefusal(lastError) {
  const text = String(lastError == null ? '' : lastError).trim();
  if (!text) return false;
  if (/^\d{3}\b/.test(text)) return /^(401|408|429|5\d\d)\b/.test(text);
  // An older page stored the photo upload step's failure as "Upload failed: HTTP 502".
  if (/^upload failed: http \d{3}\b/i.test(text)) return /^upload failed: http (401|408|429|5\d\d)\b/i.test(text);
  return /^(failed to fetch|networkerror when attempting to fetch resource\.?|load failed|network request failed|the network connection was lost\.?|the internet connection appears to be offline\.?|the request timed out\.?)$/i.test(text);
}

/** The server's message for a refused response, or the status text. */
function refusalReason(status, bodyText, statusText) {
  let message = '';
  try {
    const parsed = JSON.parse(bodyText);
    const m = parsed && parsed.message;
    message = Array.isArray(m) ? m.join('; ') : typeof m === 'string' ? m : '';
  } catch {
    message = '';
  }
  const text = (message || bodyText || statusText || '').replace(/\s+/g, ' ').trim();
  return status + ' ' + (text.length > 300 ? text.slice(0, 297) + '...' : text);
}

/**
 * Drain the form-submission queue ('gratisgis-forms' / 'submissions').
 * Bookkeeping mirrors form-offline.ts markSent/markFailed: success
 * marks the row 'sent' with sentAt (the page prunes it a week later); a
 * real refusal (a 4xx with a reason) marks 'failed' with lastError and
 * attempts+1 and is never sent again from here; a 401, 408, 429, 5xx, an
 * unexpected answer or a network failure keeps the row 'queued' (a 401
 * sets needsSignIn) and requests a browser retry. Same rules as the
 * page's drain in form-offline.ts.
 *
 * Rows whose response still contains pending offline attachments are
 * SKIPPED: uploading those needs the page's presign + PUT walk
 * (src/lib/form-attachment-upload.ts), and replicating that pipeline
 * here would double the lockstep surface. Those rows wait for the
 * in-app drain on next open; text-only submissions (the common case)
 * replay in the background.
 *
 * Rows owned by another account are left alone (isQueueRowOwnedBy
 * against the device identity), as in drainFeatureQueue.
 */
async function drainFormsQueue() {
  // Same ownership rule as the feature drain: a submission is sent only
  // under the account that captured it. The identity lives in the
  // offline database, not the forms one.
  const offlineDb = await openAppDbIfExists(OFFLINE_DB_NAME);
  let identity = null;
  if (offlineDb) {
    try {
      identity = await readOfflineIdentity(offlineDb);
    } finally {
      offlineDb.close();
    }
  }
  const db = await openAppDbIfExists(FORMS_DB_NAME);
  if (!db) return { retry: false };
  try {
    const allRows = await idbGetAll(db, FORMS_STORE).catch(() => []);
    const rows = allRows.filter((r) => isQueueRowOwnedBy(r, identity));
    const now = Date.now();
    const canClaim = (r) =>
      isQueueRowOwnedBy(r, identity) &&
      (r.status === 'queued' ||
        // A real refusal stays put (the person corrects it from the
        // outbox); only a failure that was not a refusal is sent again.
        (r.status === 'failed' && failureWasNotARefusal(r.lastError)) ||
        // 'sending' is only ever written by this worker (the page's
        // drain sends without a claim flag), so a stale one means we
        // died mid-send and should try again. swAttemptAt is our
        // private bookkeeping field; the page's QueuedSubmission type
        // neither knows nor needs it.
        (r.status === 'sending' &&
          (!r.swAttemptAt ||
            !(now - Date.parse(r.swAttemptAt) < CLAIM_STALE_MS))));
    const todo = rows
      .filter(canClaim)
      .sort((a, b) => String(a.capturedAt).localeCompare(String(b.capturedAt)));
    let retry = false;
    for (const row of todo) {
      if (responseKeepsAttachmentBytes(row.response)) continue;
      let claimed = null;
      try {
        claimed = await claimRow(db, FORMS_STORE, row.clientId, canClaim, {
          status: 'sending',
          swAttemptAt: new Date().toISOString(),
        });
      } catch {
        retry = true;
        continue;
      }
      if (!claimed) continue;
      try {
        const res = await fetch(
          '/api/portal/forms/' + row.formId + '/submissions',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              clientId: row.clientId,
              schemaVersion: row.schemaVersion,
              response: row.response,
              capturedAt: row.capturedAt,
              // The capture-time UTC offset, as the page's drain sends
              // it (sendableOffset: whole minutes within +/-14 hours).
              // Without it the server evaluates today() and now() in UTC
              // and can hide a field the collector filled in.
              ...sendableOffset(row),
            }),
          },
        );
        // The server upserts on (formId, clientId), so a duplicate
        // send (the page drain raced us) comes back 2xx. Only the API's
        // own answer (it carries the stored id) counts as accepted; a
        // 409 is a refusal, as it is for the page (classifySendStatus).
        let accepted = false;
        if (res.ok) {
          const answer = await res.json().catch(() => null);
          accepted = !!answer && typeof answer.id === 'string';
        }
        if (accepted) {
          const done = Object.assign({}, claimed, {
            status: 'sent',
            sentAt: new Date().toISOString(),
          });
          delete done.lastError;
          delete done.needsSignIn;
          delete done.swAttemptAt;
          await idbPut(db, FORMS_STORE, done);
        } else {
          const body = res.ok ? '' : await res.text().catch(() => '');
          const reason = res.ok
            ? 'Unexpected answer'
            : refusalReason(res.status, body, res.statusText);
          // Same rules as the page (form-offline.ts drain): only a
          // real refusal marks the row failed. A sign-in that has run
          // out, a busy or failing server and a slow-down leave it
          // waiting, to be sent again with the same id.
          const waiting =
            res.ok ||
            res.status === 401 ||
            res.status === 408 ||
            res.status === 429 ||
            res.status >= 500;
          const next = Object.assign({}, claimed, {
            status: waiting ? 'queued' : 'failed',
            lastError: reason,
            attempts: (row.attempts || 0) + 1,
          });
          delete next.swAttemptAt;
          if (res.status === 401) next.needsSignIn = true;
          else delete next.needsSignIn;
          await idbPut(db, FORMS_STORE, next);
          if (waiting && res.status !== 401) retry = true;
        }
      } catch {
        await idbPut(
          db,
          FORMS_STORE,
          Object.assign({}, claimed, {
            status: row.status === 'failed' ? 'failed' : 'queued',
          }),
        ).catch(() => {});
        retry = true;
      }
    }
    return { retry };
  } finally {
    db.close();
  }
}

// -------------------------------------------------------------------------
// Tile cache cap: approximate LRU for passively cached tiles.
//
// Every tile (passive browsing AND explicit offline-area downloads)
// lands in TILES_CACHE, because the tile warmer just calls fetch()
// and this worker caches whatever flows past. Eviction therefore
// must distinguish the two populations without any marker on the
// request:
//
//   - PINNED: a tile whose z/x/y footprint intersects the bbox of any
//     cached deployment (read from the app's 'deployments' store).
//     Warmed tiles are inside a deployment bbox by construction, so
//     pinning by geography keeps downloaded areas intact and releases
//     them automatically when the deployment is deleted. Passively
//     cached tiles inside a downloaded area are pinned too; that
//     false positive is fine, the user explicitly wants that area
//     offline.
//   - GRACE: tiles written in the last TILE_WRITE_GRACE_MS are never
//     evicted, covering the mid-download window before the manifest
//     (and so the pinning bbox) exists.
//   - Everything else is evictable, oldest write first, down to
//     RUNTIME_TILE_CAP entries.
//
// "Oldest write" is the approximation here: we log write times in a
// tiny IndexedDB store (the Cache API has no timestamps) but do NOT
// update the log on cache hits, because that would cost an IndexedDB
// write per tile READ on the map's hottest path. A tile viewed daily
// but written once can therefore be evicted despite being warm; it
// re-fetches online and re-enters the log as the newest entry, so
// repeated cycles approximate LRU. style.json entries are exempt:
// a handful of tiny records that vector basemaps cannot start
// offline without.
// -------------------------------------------------------------------------

let swMetaDbPromise = null;

/** Open (or create) the SW-owned metadata DB. Cached per SW lifetime. */
function openSwMetaDb() {
  if (swMetaDbPromise) return swMetaDbPromise;
  swMetaDbPromise = new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(SW_META_DB, SW_META_VERSION);
    } catch {
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TILE_WRITES_STORE)) {
        db.createObjectStore(TILE_WRITES_STORE, { keyPath: 'url' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
  return swMetaDbPromise;
}

/** Best-effort write-time log entry for a freshly cached tile. */
async function recordTileWrite(url) {
  const db = await openSwMetaDb();
  if (!db) return;
  try {
    db.transaction(TILE_WRITES_STORE, 'readwrite')
      .objectStore(TILE_WRITES_STORE)
      .put({ url, writtenAt: Date.now() });
  } catch {
    // Log is best-effort: a tile with no log row is treated as
    // oldest by the sweep, which at worst evicts it early and it
    // re-fetches online.
  }
}

/** url -> writtenAt map for the sweep. */
async function readTileWriteTimes() {
  const out = new Map();
  const db = await openSwMetaDb();
  if (!db) return out;
  try {
    const rows = await idbRequest(
      db
        .transaction(TILE_WRITES_STORE, 'readonly')
        .objectStore(TILE_WRITES_STORE)
        .getAll(),
    );
    for (const r of rows || []) {
      if (r && typeof r.url === 'string') out.set(r.url, r.writtenAt || 0);
    }
  } catch {
    // Fall through with whatever we collected.
  }
  return out;
}

/** Remove specific URLs from the write log (after eviction). */
async function deleteTileWriteEntries(urls) {
  if (urls.length === 0) return;
  const db = await openSwMetaDb();
  if (!db) return;
  await new Promise((resolve) => {
    let tx;
    try {
      tx = db.transaction(TILE_WRITES_STORE, 'readwrite');
    } catch {
      resolve();
      return;
    }
    const store = tx.objectStore(TILE_WRITES_STORE);
    for (const u of urls) store.delete(u);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}

/** Drop the whole write log (tile cache cleared / sign-out). */
async function clearTileWriteLog() {
  const db = await openSwMetaDb();
  if (!db) return;
  await new Promise((resolve) => {
    let tx;
    try {
      tx = db.transaction(TILE_WRITES_STORE, 'readwrite');
    } catch {
      resolve();
      return;
    }
    tx.objectStore(TILE_WRITES_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}

/**
 * Drop write-log rows whose cache entry no longer exists. Runs on
 * activate: the log DB is not version-suffixed, so a CACHE_VERSION
 * rotation (which empties the tiles cache) would otherwise leave the
 * log full of ghosts.
 */
async function pruneTileWriteLog() {
  const db = await openSwMetaDb();
  if (!db) return;
  const cache = await caches.open(TILES_CACHE);
  const keys = await cache.keys();
  const live = new Set(keys.map((r) => r.url));
  await new Promise((resolve) => {
    let tx;
    try {
      tx = db.transaction(TILE_WRITES_STORE, 'readwrite');
    } catch {
      resolve();
      return;
    }
    const cursorReq = tx.objectStore(TILE_WRITES_STORE).openCursor();
    cursorReq.onsuccess = () => {
      const c = cursorReq.result;
      if (!c) return; // transaction completes on its own
      if (!live.has(c.value.url)) c.delete();
      c.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}

// Extraction twin of TILE_PATH_PATTERN, applied to a pathname (no
// query part, so the terminator is end-of-string). It only ever sees
// keys already in TILES_CACHE, and isTileRequest decides what gets
// there, so it needs no DATA_LAYER_TILE_PATTERN exclusion of its own:
// data-layer MVT entries written before that exclusion existed are
// swept like any other tile until the next deploy rotates
// CACHE_VERSION and drops the whole bucket.
const TILE_ZXY_EXTRACT =
  /\/(\d+)\/(\d+)\/(\d+)(?:[@.][^/?]*)?(?:\.(?:png|jpe?g|webp|pbf|mvt))?$/i;

/**
 * Parse z/x/y out of a tile URL. Returns null for non-slippy entries
 * (WMS GetMap, style.json) and for implausible matches (a date-like
 * /2024/01/15/ path segment fails the z <= 25 and x,y < 2^z checks).
 */
function parseTileZxy(url) {
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const m = TILE_ZXY_EXTRACT.exec(pathname);
  if (!m) return null;
  const z = Number(m[1]);
  const x = Number(m[2]);
  const y = Number(m[3]);
  if (!Number.isInteger(z) || z < 0 || z > 25) return null;
  const extent = Math.pow(2, z);
  if (!Number.isInteger(x) || x < 0 || x >= extent) return null;
  if (!Number.isInteger(y) || y < 0 || y >= extent) return null;
  return { z, x, y };
}

/** North-edge latitude of tile row y at zoom with 2^z rows. */
function tileRowLat(y, extent) {
  const t = Math.PI * (1 - (2 * y) / extent);
  return (Math.atan(Math.sinh(t)) * 180) / Math.PI;
}

/** Does tile (z, x, y in XYZ orientation) touch bbox [w, s, e, n]? */
function tileXyzTouchesBbox(z, x, y, bbox) {
  const extent = Math.pow(2, z);
  const west = (x / extent) * 360 - 180;
  const east = ((x + 1) / extent) * 360 - 180;
  const north = tileRowLat(y, extent);
  const south = tileRowLat(y + 1, extent);
  return west <= bbox[2] && east >= bbox[0] && south <= bbox[3] && north >= bbox[1];
}

/**
 * Bbox test used for pinning. Checks the y value under BOTH the XYZ
 * and the TMS-flipped interpretation: the warmer supports {-y}
 * templates and the URL alone cannot tell us which scheme a provider
 * uses. A false positive merely pins one extra tile; a false negative
 * would evict part of a downloaded area.
 */
function tileTouchesBbox(t, bbox) {
  if (tileXyzTouchesBbox(t.z, t.x, t.y, bbox)) return true;
  const flipped = Math.pow(2, t.z) - 1 - t.y;
  return tileXyzTouchesBbox(t.z, t.x, flipped, bbox);
}

/** Pinning bboxes: every cached deployment's envelope. */
async function readDeploymentBboxes() {
  const db = await openAppDbIfExists(OFFLINE_DB_NAME);
  if (!db) return [];
  try {
    const rows = await idbGetAll(db, OFFLINE_DEPLOYMENTS_STORE).catch(() => []);
    return rows
      .map((d) => d && d.bbox)
      .filter(
        (b) =>
          Array.isArray(b) &&
          b.length === 4 &&
          b.every((n) => typeof n === 'number' && Number.isFinite(n)),
      );
  } finally {
    db.close();
  }
}

/**
 * Evict unpinned tiles beyond RUNTIME_TILE_CAP, oldest write first.
 * Throttled because the scan is O(cache size); `force` (activate)
 * bypasses the throttle. Failures are swallowed: eviction is a
 * hygiene job and must never break tile serving.
 */
async function sweepTileCache(force) {
  const now = Date.now();
  if (!force && now - lastTileSweepAt < TILE_SWEEP_MIN_INTERVAL_MS) return;
  lastTileSweepAt = now;
  try {
    const cache = await caches.open(TILES_CACHE);
    const requests = await cache.keys();
    // Fast path: under the cap even before subtracting pinned tiles.
    if (requests.length <= RUNTIME_TILE_CAP) return;
    // Second fast path: under the cap once the pinned tiles counted by
    // a recent full scan are taken off.
    if (
      !force &&
      now - lastFullScanAt < TILE_FULL_SCAN_MAX_AGE_MS &&
      requests.length - lastPinnedCount <= RUNTIME_TILE_CAP
    ) {
      return;
    }
    const bboxes = await readDeploymentBboxes();
    const writeTimes = await readTileWriteTimes();
    const evictable = [];
    let pinned = 0;
    for (const req of requests) {
      const url = req.url;
      let pathname = '';
      try {
        pathname = new URL(url).pathname;
      } catch {
        pathname = '';
      }
      // style.json entries are tiny, few, and required to boot a
      // vector basemap offline. Never evict them.
      if (STYLE_JSON_PATTERN.test(pathname)) continue;
      const t = parseTileZxy(url);
      if (t && bboxes.some((b) => tileTouchesBbox(t, b))) {
        pinned += 1;
        continue;
      }
      evictable.push({ req, url, writtenAt: writeTimes.get(url) || 0 });
    }
    lastPinnedCount = pinned;
    lastFullScanAt = now;
    const overflow = evictable.length - RUNTIME_TILE_CAP;
    if (overflow <= 0) return;
    // Grace: never evict very recent writes (see TILE_WRITE_GRACE_MS).
    // Missing log rows read as writtenAt 0, i.e. oldest; a just-
    // written tile whose log entry has not committed yet could in
    // principle be swept, but sweeps are a minute apart and the tile
    // simply re-fetches online, so we accept that sliver.
    const candidates = evictable
      .filter((e) => now - e.writtenAt >= TILE_WRITE_GRACE_MS)
      .sort((a, b) => a.writtenAt - b.writtenAt)
      .slice(0, overflow);
    if (candidates.length === 0) return;
    await Promise.all(candidates.map((e) => cache.delete(e.req)));
    await deleteTileWriteEntries(candidates.map((e) => e.url));
  } catch {
    // Never let cache hygiene break the worker.
  }
}

// -------------------------------------------------------------------------
// Fetch strategy helpers
// -------------------------------------------------------------------------

/**
 * Keep an already-open Cache at or under `cap` entries by deleting the
 * oldest ones. `isExempt(pathname)` names entries that are never
 * evicted whatever their age.
 *
 * "Oldest" is the Cache API's own order: `keys()` returns entries in
 * the order they were added, so no timestamp log is needed here. That
 * only holds if a refresh moves an entry to the back, which is why
 * every caller runs `cache.delete(key)` before `cache.put(key)`: the
 * spec's put does replace-then-append, but the explicit delete is the
 * part of that contract this trim actually depends on, and it should
 * be visible at the call site rather than assumed.
 *
 * Failures are swallowed: this is hygiene and must never fail a fetch.
 */
async function trimCache(cache, cap, isExempt) {
  try {
    const keys = await cache.keys();
    let overflow = keys.length - cap;
    if (overflow <= 0) return;
    for (const req of keys) {
      if (overflow <= 0) break;
      let pathname = '';
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        pathname = '';
      }
      if (isExempt(pathname)) continue;
      await cache.delete(req);
      overflow -= 1;
    }
  } catch {
    // Never let cache hygiene break the worker.
  }
}

/** The pre-cached shell must survive any trim. It lives in SHELL_CACHE
 *  today, so PAGES_CACHE never holds it, but the trim is the one place
 *  that can silently delete a page, and the exemption is what keeps a
 *  future change to where the shell is stored from turning it into the
 *  offline entry point being evicted by ordinary browsing. */
function isPrecachedShellPath(pathname) {
  return PRECACHED_SHELL_PATHS.includes(pathname);
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    cache.put(request, response.clone());
  }
  return response;
}

/**
 * Cache-first strategy for tiles. Tiles change rarely; serving from
 * cache is correct almost always and dramatically faster on cellular.
 * On a cache miss we fetch + populate so subsequent visits are
 * instantaneous. On a cache miss + network failure (offline) we
 * return a 504 so MapLibre paints the missing-tile placeholder
 * rather than waiting indefinitely.
 *
 * Cross-origin tiles used to get special care here: opaque responses
 * were cached on the reasoning that `response.ok` is false for
 * no-cors yet the body is still usable by MapLibre. Both halves are
 * true and the conclusion was still wrong, because an opaque response
 * reports status 0 whether it carries a tile or a 429, so "any
 * non-error response" could not actually tell the difference. See
 * the note in the body: we now cache only what we can verify.
 *
 * Every successful write also logs a write-time row and pokes the
 * (throttled) eviction sweep; see "Tile cache cap" above.
 */
async function tileCacheFirst(request) {
  const cache = await caches.open(TILES_CACHE);
  const cached = await cache.match(request);
  if (cached) {
    let revalidate = false;
    try {
      revalidate = isRevalidatedTile(new URL(request.url));
    } catch {
      revalidate = false;
    }
    if (revalidate) void fetchAndCacheTile(cache, request).catch(() => {});
    return cached;
  }
  try {
    return await fetchAndCacheTile(cache, request);
  } catch {
    // Offline + no cache. Return a 504 so MapLibre's tile-error
    // handler renders the placeholder rather than retrying forever.
    return new Response('', {
      status: 504,
      statusText: 'Tile not in cache',
    });
  }
}

/** Fetch a tile and store it when its status is readable and OK.
 *  Rejects when the network does. */
async function fetchAndCacheTile(cache, request) {
  const response = await fetch(request);
  // Cache only responses whose status we can actually read.
  //
  // This used to accept `response.type === 'opaque'` as well, right
  // under a comment saying "don't cache 4xx/5xx; a 404 tile
  // shouldn't poison the cache". Those two statements contradict
  // each other: an opaque response has status 0 and hides the real
  // one, so a 429 from a rate-limiting provider, or a 403 from one
  // that has blocked you, is indistinguishable from a tile and was
  // cached as if it were. Cache-first then serves that error for
  // the life of the cache. It presents as a permanently blank
  // basemap with no network requests and nothing in the console,
  // and it is most likely to happen straight after a large prefetch,
  // which is exactly what the old offline download did.
  //
  // The cost is that a provider serving tiles without CORS headers
  // is no longer cached, because we cannot tell success from
  // failure there. That is the right trade: unverifiable caching is
  // how the cache got poisoned. OSM and Carto both send
  // `Access-Control-Allow-Origin: *`, so the providers that matter
  // are unaffected, and the ones that are not are also the ones
  // whose terms we now refuse to prefetch anyway.
  if (response && response.ok) {
    // Clone before put: response body can only be consumed once.
    cache
      .put(request, response.clone())
      .then(() => {
        void recordTileWrite(request.url);
        void sweepTileCache(false);
      })
      .catch(() => {
        /* quota exhaustion or storage failure; ignore, the live
           response still flows through to MapLibre */
      });
  }
  return response;
}

/**
 * Aggregate stats for the tile cache. Used by the field UI's
 * storage panel to surface "X tiles cached, Y MB" alongside the
 * IndexedDB usage. Iterating the cache keys is O(N tile entries);
 * fine for the few-thousand range a typical offline area produces.
 */
async function tileCacheStats() {
  try {
    const cache = await caches.open(TILES_CACHE);
    const requests = await cache.keys();
    let bytes = 0;
    // Best-effort byte count: many cross-origin tile responses don't
    // carry Content-Length, so we read the cached blob's size where
    // available and estimate ~12KB per tile when not. Cheap because
    // the cache is local; a few thousand tiny lookups complete fast.
    for (const req of requests) {
      const res = await cache.match(req);
      if (!res) continue;
      const len = res.headers.get('content-length');
      if (len) {
        const n = Number.parseInt(len, 10);
        bytes += Number.isFinite(n) ? n : 12_000;
      } else {
        const blob = await res.clone().blob().catch(() => null);
        bytes += blob?.size ?? 12_000;
      }
    }
    return { count: requests.length, bytes };
  } catch {
    return { count: 0, bytes: 0 };
  }
}

/**
 * Navigation handler for /field. Network-first so the live catalog
 * always wins when there's signal; on network failure we serve the
 * pre-cached static shell that hydrates from IndexedDB. The shell
 * lists every cached deployment with a tap target back into the
 * runtime, so the user can keep working offline.
 */
async function fieldNavigateWithFallback(request) {
  try {
    const response = await fetch(request);
    await cachePageResponse(request, response);
    return response;
  } catch {
    // The real catalog if we have ever loaded it, since it is richer
    // than the static shell (and matches what the user last saw).
    const page = await matchCachedPage(request);
    if (page) return page;
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(FIELD_OFFLINE_SHELL);
    if (cached) return cached;
    // SW couldn't pre-cache the shell at install time. Last-resort
    // inline HTML so the user isn't dumped on the browser's
    // generic "no internet" screen.
    return new Response(
      '<!DOCTYPE html><meta charset="utf-8"><title>Offline</title>' +
        '<body style="font-family:system-ui;padding:2rem;color:#333;">' +
        '<h1>Offline</h1><p>The cached catalog page is missing. ' +
        'Reconnect and reload to refresh.</p></body>',
      { headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
  }
}

/**
 * Cache key for a navigable page: origin + pathname, query dropped.
 *
 * The offline shell links to `/items/<id>/field?from=field` while a
 * tap from inside the app arrives without the query. Cache entries are
 * keyed by full URL, so keeping the query would file those as two
 * different pages and the shell's link would miss the copy the user
 * actually loaded. Nothing on these two routes renders differently for
 * the query (`from` only picks which way the back arrow points), so
 * one entry per path is the truthful key.
 */
function pageCacheKey(url) {
  return new Request(url.origin + url.pathname, { method: 'GET' });
}

/**
 * Store a navigation response for offline reuse.
 *
 * Refuses anything that is not a plain 200 for the page that was asked
 * for. A redirected response is the important case: when the session
 * has expired the server bounces to the identity provider, and caching
 * THAT under the runtime's path would pin a login screen as the
 * deployment's offline page, with no network to correct it.
 */
async function cachePageResponse(request, response) {
  try {
    if (!response || !response.ok || response.redirected) return;
    if (response.type !== 'basic' && response.type !== 'default') return;
    const url = new URL(request.url);
    // A collection that opens as a map or as a form list can be loaded
    // either way with ?entry=. Both share one cache key (the query is
    // dropped on purpose), so only the default entry is stored; a
    // visit with ?entry= must not replace it.
    if (FIELD_RUNTIME_PATH.test(url.pathname) && url.searchParams.has('entry')) {
      return;
    }
    const cache = await caches.open(PAGES_CACHE);
    const key = pageCacheKey(url);
    // A public-shared deployment renders a 200 read-only page for a
    // visitor with no session (expired, say), and that is not a
    // redirect, so it used to overwrite the signed-in copy. Offline,
    // the collector then had no Add button until they could sign in
    // again. The signed-in render carries a marker; without it, keep
    // whatever copy is already here.
    if (FIELD_RUNTIME_PATH.test(url.pathname)) {
      const html = await response.clone().text();
      if (!html.includes(FIELD_SIGNED_IN_MARKER) && (await cache.match(key))) {
        return;
      }
    }
    // Delete first so a page opened again counts as the newest entry
    // for the trim's oldest-first order (see trimCache).
    await cache.delete(key);
    await cache.put(key, response.clone());
    await trimCache(cache, PAGES_CACHE_CAP, isPrecachedShellPath);
  } catch {
    // Caching is an optimisation; never fail the navigation for it.
    // Quota is the expected reason, and the tile sweep reclaims.
  }
}

/** The last good copy of this page, if we have one. */
async function matchCachedPage(request) {
  try {
    const cache = await caches.open(PAGES_CACHE);
    return (await cache.match(pageCacheKey(new URL(request.url)))) || null;
  } catch {
    return null;
  }
}

/**
 * Navigation handler for a deployment's field runtime.
 *
 * The fallback chain matters more than the caching. Before this, an
 * installed PWA cold-started with no signal rendered its deployment
 * list and then dropped the user on the browser's no-internet page the
 * moment they tapped one, which reads as "the offline app does not
 * work offline". Now: live page, else this deployment's last good
 * page, else the catalog shell, which at least keeps them inside the
 * app and shows what is cached.
 */
async function fieldRuntimeNavigate(request) {
  try {
    const response = await fetch(request);
    await cachePageResponse(request, response);
    return response;
  } catch {
    const page = await matchCachedPage(request);
    if (page) return page;
    const cache = await caches.open(SHELL_CACHE);
    const shell = await cache.match(FIELD_OFFLINE_SHELL);
    if (shell) return shell;
    return new Response(
      '<!DOCTYPE html><meta charset="utf-8"><title>Offline</title>' +
        '<body style="font-family:system-ui;padding:2rem;color:#333;">' +
        '<h1>Offline</h1><p>This deployment has not been opened on ' +
        'this device yet, so there is no cached copy to show. ' +
        'Reconnect and open it once to make it available offline.' +
        '</p></body>',
      {
        status: 503,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    );
  }
}

/**
 * Network-first for the geojson endpoints, with the last good copy as
 * the offline fallback.
 *
 * A fallback is marked with SW_FALLBACK_HEADER so a caller that needs
 * live data (the offline download's paged walk) can tell it from a
 * real answer. With no cached copy the answer is a 504, not an empty
 * FeatureCollection: an empty 200 read as "no more features", so a
 * dropped request in the middle of a download stored a truncated
 * layer and recorded it as complete. MapLibre treats a failed source
 * fetch as a source error, not a crash.
 *
 * Keyset pages (a `cursor` in the query) are not cached. They are only
 * read by the download walk, which writes them to IndexedDB already,
 * so a copy here spent quota for nothing.
 */
async function networkFirstWithCache(request, cacheName, cap) {
  const cache = await caches.open(cacheName);
  let cacheable;
  try {
    cacheable = !new URL(request.url).searchParams.has('cursor');
  } catch {
    cacheable = false;
  }
  try {
    const response = await fetch(request);
    if (response.ok && cacheable) {
      // Clone before the write chain starts: the body can only be
      // consumed once and the live response is returned below. Delete
      // before put so a re-viewed layer counts as the newest entry for
      // the trim (see trimCache). Not awaited: the response should
      // reach the map without waiting on cache housekeeping.
      const copy = response.clone();
      cache
        .delete(request)
        .then(() => cache.put(request, copy))
        .then(() => trimCache(cache, cap, () => false))
        .catch(() => {
          // Quota or storage failure; the live response still flows.
        });
    }
    return response;
  } catch {
    // Network failed: serve from cache, marked as a fallback.
    const cached = cacheable ? await cache.match(request) : null;
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set(SW_FALLBACK_HEADER, '1');
      return new Response(cached.body, {
        status: cached.status,
        statusText: cached.statusText,
        headers,
      });
    }
    return new Response(
      JSON.stringify({ message: 'Offline and no cached copy' }),
      {
        status: 504,
        headers: {
          'content-type': 'application/json',
          [SW_FALLBACK_HEADER]: '1',
        },
      },
    );
  }
}
