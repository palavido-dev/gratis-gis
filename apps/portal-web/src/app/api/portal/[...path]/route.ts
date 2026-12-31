// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Portal-api proxy. The browser hits /api/portal/<rest> and this route
 * forwards the request to portal-api with the current user's Keycloak
 * access token attached server-side. Keeps the JWT off the client while
 * giving interactive pages a simple fetch-to-relative-URL story.
 *
 * Only verbs we currently use are wired; add more as needed.
 */
import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { resolveRouteSession, type CookieWrite } from '@/lib/session-roll';
import { isSessionStale } from '@/lib/session-state';
import { mintRequestId } from '@/lib/api-error';
import {
  fetchFailureReason,
  isLongRunningPath,
  longRunningFetch,
} from '@/lib/long-running-fetch';
import {
  hasUnsafePathSegment,
  isCrossOriginMutation,
  PRINT_READ_HEADER,
  printReadBearer,
  securityResponseHeaders,
} from '@/lib/bff-guards';
import { isPrivateStorageProxyPath } from '@/lib/storage-key';
import { PAGE_CSP } from '@/lib/content-security-policy.mjs';
import { forwardAddressHeaders } from '@/lib/tenant-host';
import { cookiesForCustomHost, customSessionCookieHeader, isCustomHostRequest, originHeaders } from '@/lib/custom-host';
import { anonymousRoutingGet, anonymousRoutingPost } from '@/lib/anonymous-routing-paths';

const API_BASE = process.env.PORTAL_API_URL ?? 'http://localhost:4000';

/**
 * #195: one log line per minute (not per request) when a request
 * arrives with a session whose token refresh has failed. A single
 * map view fires dozens of byte-range reads, so an unthrottled log
 * would bury everything else while adding no information.
 */
let lastStaleWarnAt = 0;
function warnStaleSession(method: string, suffix: string): void {
  const now = Date.now();
  if (now - lastStaleWarnAt < 60_000) return;
  lastStaleWarnAt = now;
  // eslint-disable-next-line no-console
  console.warn(
    `[bff] session token refresh failed; treating as signed out ` +
      `(${method} /api/${suffix.slice(0, 80)})`,
  );
}


/**
 * Anonymous-fallback rewrites for #307. When the caller has no
 * session, GETs to a small allowlist of paths get forwarded
 * without an auth header. portal-api enforces access='public' on
 * each underlying endpoint, so anonymous calls to these paths are
 * safe; everything else still 401s.
 *
 * Two flavors:
 *   - Rewrite to `/api/public/...`: portal-api has a separate
 *     read-only public controller for that surface
 *     (items, layers/geojson, layers/features, items/:id/proxy).
 *   - Pass through unchanged: portal-api's controller is marked
 *     `@Public()` and branches on whether `@CurrentUser()` is
 *     null. The storage endpoint at `storage/private/:kind/:key`
 *     works this way (see storage.controller.ts getPrivateAsset).
 *     Returning the suffix unchanged signals "allowed anonymous,
 *     no rewrite needed."
 *
 * Allowlist:
 *   - items/:id                          -> public/items/:id
 *   - items/:id/layers/:layer/geojson    -> public/items/:id/layers/:layer/geojson
 *   - items/:id/layers/:layer/features   -> public/items/:id/layers/:layer/features
 *   - items/:id/layers/:layer/features-search
 *                                        -> public/items/:id/layers/:layer/features-search
 *   - items/:id/layers/:layer/aggregate  -> public/items/:id/layers/:layer/aggregate
 *   - items/:id/layers/:layer/tile/:z/:x/:y.mvt
 *                                        -> public/items/:id/layers/:layer/tile/:z/:x/:y.mvt
 *   - items/:id/proxy/...                -> public/items/:id/proxy/...
 *   - items/:id/thumbnail.svg            -> items/:id/thumbnail.svg (passthrough)
 *   - storage/private/:kind/:key         -> storage/private/:kind/:key (passthrough)
 *   - storage/private/:kind/o/:org/:key  -> same (passthrough)
 *
 * Anything else (item lists, dependents lookups, write verbs)
 * stays auth-gated. Lists are deliberately not in the allowlist
 * because /api/public/items?type=basemap is a tiny custom surface
 * and the ?type=basemap parameter pattern doesn't generalize to
 * the rest of the items list contract.
 */
function publicRewriteForAnonymousGet(suffix: string): string | null {
  // Travel time (#857): whether the What's Here mode is offered.
  const routing = anonymousRoutingGet(suffix);
  if (routing) return routing;
  if (/^items\/[^/]+$/.test(suffix)) {
    return `public/${suffix}`;
  }
  // `aggregate` joins the read mirrors here for the dashboard
  // widgets: an indicator or chart on a publicly-shared app asks for
  // its own numbers, and portal-api's public mirror applies the
  // public tier boundary the same way the feature mirrors do. Missing
  // this row is the documented failure shape on this file: the API
  // half looks correct, the widget renders empty, and it reads as a
  // broken dashboard rather than a missing allowlist entry.
  if (
    /^items\/[^/]+\/layers\/[^/]+\/(geojson|features|features-search|features-page|filtered-extent|aggregate)$/.test(
      suffix,
    )
  ) {
    return `public/${suffix}`;
  }
  // MVT tile path for v3 data_layer items. The custom + viewer
  // runtimes build their MapLibre source URLs against the portal's
  // native /tile/:z/:x/:y.mvt shape (they don't know about OGC
  // Tiles), so an anon viewer of a publicly-shared app fetches
  // tiles here. portal-api mirrors the auth'd route as
  // /api/public/items/:id/layers/:layerId/tile/:z/:x/:y.mvt gated
  // on access='public'. Symptom this fixes: WV Parcels (1.4M
  // polygons) failed to draw for anon visitors -- the runtime
  // requested tiles at z=11 and got 401 at the BFF, never reaching
  // portal-api. The county boundaries + flood services rendered
  // fine in the same view because they use the items/:id/proxy/
  // path (already in the allowlist below).
  if (
    /^items\/[^/]+\/layers\/[^/]+\/tile\/\d+\/\d+\/\d+\.mvt$/.test(suffix)
  ) {
    return `public/${suffix}`;
  }
  // The layer's TileJSON, which the map reads for the tile zoom range
  // (minzoom / maxzoom) of its vector source. Same public mirror and
  // same access='public' gate as the tiles it describes.
  if (/^items\/[^/]+\/layers\/[^/]+\/tilejson\.json$/.test(suffix)) {
    return `public/${suffix}`;
  }
  // Org-uploaded map icons. A public map draws with them, so the
  // list is read signed out too. portal-api's GET /map-icons is
  // @Public() and answers only the icons of the org the visitor's
  // address belongs to (an empty list when that is unclear), so this
  // is a passthrough. Exact path, GET only (uploads stay signed in).
  if (suffix === 'map-icons') {
    return suffix;
  }
  // Designer-baked thumbnail SVG. Public landing tiles + anon
  // catalog cards point their <img src> at this endpoint via
  // synthesizeThumbnailUrl. portal-api's thumbnail route is now
  // @Public() and branches on @CurrentUser() (full ACL when
  // signed in, access='public' fast path when anon), so the BFF
  // forwards the suffix unchanged rather than rewriting to
  // /public/items/.../thumbnail.svg. Same passthrough pattern as
  // the storage entry below.
  if (/^items\/[^/]+\/thumbnail\.svg$/.test(suffix)) {
    return suffix;
  }
  // #154 Drawings list on a public map. portal-api's GET
  // /api/items/:mapId/drawings is @Public() and gates anon reads
  // to access='public' inside the service. Anonymous viewers
  // load this from the markup panel; without the BFF passthrough
  // the panel would 401 before reaching portal-api. Passthrough
  // rather than rewrite because portal-api hosts a single route
  // that branches on the optional bearer token.
  if (/^items\/[^/]+\/drawings$/.test(suffix)) {
    return suffix;
  }
  // #155 Threaded comments list on a public item. Same pattern
  // as drawings above: the GET route is @Public() and the
  // service gates non-public reads against canRead.
  if (/^items\/[^/]+\/comments$/.test(suffix)) {
    return suffix;
  }
  // Anonymous service-proxy passthrough: a public viewer that
  // references an external service (ArcGIS / WMS / WFS / WMTS)
  // hits /items/:id/proxy/<sub-path>?... at runtime to fetch
  // tiles or features. The matching public endpoint is gated on
  // access='public' and injects stored credentials server-side
  // before forwarding upstream, so the credential never leaves
  // the server. See public-proxy.controller.ts.
  if (/^items\/[^/]+\/proxy(\/.*)?$/.test(suffix)) {
    return `public/${suffix}`;
  }
  // OSM preset catalog (#OSM).  The recipe editor + runtime
  // panel fetch this from the browser on first render so users
  // can pick OSM presets at design / run time.  Catalog is the
  // ISC-licensed iD tagging schema -- open data, anon-safe to
  // serve.  Passthrough rather than rewrite because portal-api
  // already mounts the route at /api/public/osm/presets to match
  // the prefix every client uses.
  if (suffix === 'public/osm/presets') {
    return suffix;
  }
  // Anonymous file-item / attachment fetch. A publicly-shared
  // web-app embedding a logo or a file-item points its <img src>
  // at /api/portal/storage/private/<kind>/<key>. portal-api's
  // storage controller is @Public() and falls back to an
  // access='public' check on the parent item when no Bearer
  // token is present. The BFF was still 401-ing those requests
  // before this allowlist entry landed, which is why the WV
  // Parcel Viewer logo kept "going missing" after every
  // backend-only fix (9e3f624 + df663fd patched portal-api but
  // not the BFF). Passthrough: the portal-api route is the same
  // for anon and authed; no /public/storage/ controller exists
  // because we don't need one.
  // Both key layouts, read with the shared key parser mirror:
  // `<kind>/<key>` and `<kind>/o/<orgId>/<key>`.
  if (isPrivateStorageProxyPath(suffix)) {
    return suffix;
  }
  // #179 point-cloud range proxy. A public map with a point cloud
  // layer streams octree nodes from /point-cloud/:itemId/file with
  // Range headers. portal-api's route is @Public() and branches on
  // the optional bearer token (full item ACL when signed in,
  // access='public' resolution when anon), so this is a
  // passthrough, same pattern as the storage entry above.
  if (/^point-cloud\/[^/]+\/file(\.copc\.laz)?$/.test(suffix)) {
    return suffix;
  }
  // #185 tile-layer range proxy. A public map with an imagery
  // overlay layer range-reads /tile-layer/:itemId/file the same
  // way; portal-api's route is @Public() with the same dual ACL
  // path, so passthrough again.
  if (/^tile-layer\/[^/]+\/file(\.pmtiles|\.cog)?$/.test(suffix)) {
    return suffix;
  }
  // #211 elevation mosaic tiles. A public map whose terrain stack
  // has 2+ DEMs fetches composed raster-dem tiles here; portal-api's
  // route is @Public() and authorizes each ?stack= entry through
  // the same dual ACL as the tile-layer file proxy above, so
  // passthrough again.
  if (/^elevation-mosaic\/\d+\/\d+\/\d+\.png$/.test(suffix)) {
    return suffix;
  }
  return null;
}

/**
 * Anonymous-POST allowlist (#146). The /feedback endpoint on
 * portal-api is decorated @Public() and is meant for any visitor
 * (including unauthenticated public-test-instance testers) to
 * leave a comment without needing a GitHub account or a portal
 * sign-in. The BFF normally 401s unauthenticated non-GET
 * requests; this allowlist makes specific POST paths fall
 * through unauthenticated so portal-api's own @Public()
 * decorator can take over.
 *
 * Keep this list TINY. Every entry is a public attack surface.
 * Each path needs:
 *   - portal-api side: @Public() decorator AND rate limit AND
 *     honeypot or equivalent bot defense.
 *   - portal-web side: explicit regex below, no parameters in
 *     the path that could be smuggled into a different handler.
 */
function isAnonymousPostAllowed(suffix: string): boolean {
  if (suffix === 'feedback') return true;
  // What's Here (#796) on a public app: the area is resolved once by
  // this POST and the reads that follow are the public aggregate
  // mirror. portal-api's handler is @Public(), throttled, size
  // checked, and stores a shape only (see
  // area-of-interest.controller.ts for why that stands in for the
  // honeypot). Exact path, no parameters.
  if (suffix === 'areas-of-interest') return true;
  // What's Here PDF (#796) on a public app. portal-api's handler is
  // @Public(), throttled to 10/min, and reads public layers only for
  // an anonymous caller (whats-here-report.service.ts). Exact path.
  if (suffix === 'whats-here/report') return true;
  // The panel's combined aggregate (one request for every layer of an
  // area). portal-api's handler is @Public(), throttled to 20/min, and
  // reads public layers only, clipped to the public tier, for an
  // anonymous caller. Exact path.
  if (suffix === 'whats-here/aggregate') return true;
  // Travel time areas for What's Here (#857): lib/anonymous-routing-paths.ts.
  if (anonymousRoutingPost(suffix)) return true;
  // Tool-run for publicly-shared Custom Web Apps embedding an OSM
  // tool. portal-api's POST /api/tools/:id/run is @Public() and
  // refuses any tool item whose access != 'public' (and any output
  // sink that would touch private data layers, see
  // recipe-runner.service.ts). The BFF allowlist entry is the gate
  // that lets the request reach portal-api in the first place;
  // without it the BFF 401s anonymous POSTs and the embedded tool
  // appears broken to every signed-out visitor.
  //
  // Strict path shape: `tools/<uuid>/run` with no query smuggling.
  // The 8-4-4-4-12 hex pattern is the same gate isUuidShape() uses
  // server-side; defense-in-depth against a stray non-UUID segment
  // reaching the tool runner.
  if (
    /^tools\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/run$/.test(
      suffix,
    )
  ) {
    return true;
  }
  return false;
}

const ITEM_UUID =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/**
 * Anonymous markup writes (#154 / R3-anonymous-markup). When a map
 * has `allowAnonymousDrawings` on, portal-api's drawings create /
 * update / delete routes are @Public() and mint a stable anon
 * cookie. The BFF must let those verbs through unauthenticated so
 * the cookie session can reach portal-api.
 *
 * Strict shapes only:
 *   - POST   items/<uuid>/drawings
 *   - PATCH  items/<uuid>/drawings/<uuid>
 *   - DELETE items/<uuid>/drawings/<uuid>
 *
 * Explicitly excluded (stay auth-gated):
 *   - POST   .../drawings/<uuid>/promote
 *   - PATCH  .../drawings/settings/allow-anonymous
 */
function isAnonymousDrawingMutationAllowed(
  suffix: string,
  method: string,
): boolean {
  if (method === 'POST') {
    return new RegExp(`^items\\/${ITEM_UUID}\\/drawings$`).test(suffix);
  }
  if (method === 'PATCH' || method === 'DELETE') {
    return new RegExp(
      `^items\\/${ITEM_UUID}\\/drawings\\/${ITEM_UUID}$`,
    ).test(suffix);
  }
  return false;
}

async function forward(req: NextRequest, pathSegments: string[]) {
  const { response, cookies } = await forwardInner(req, pathSegments);
  for (const c of cookies) response.cookies.set(c.name, c.value, c.options);
  return response;
}

async function forwardInner(
  req: NextRequest,
  pathSegments: string[],
): Promise<{ response: NextResponse; cookies: CookieWrite[] }> {
  // Per-hop timing log behind the BFF_TIMING flag. Lets us split a
  // slow page load into "cookie + getServerSession" vs "upstream
  // fetch to portal-api" vs "body shaping". With ~24 items in the
  // dev DB, none of those should take more than tens of ms; if the
  // log shows a 20s+ value on any hop, that's where the time is.
  const trace = process.env.BFF_TIMING === '1';
  const t0 = trace ? Date.now() : 0;

  // Not getServerSession: it runs the jwt callback (token refresh,
  // idle activity stamp) but cannot write the result back in a route
  // handler. resolveRouteSession returns the cookie writes, which
  // forward() puts on whatever response it returns.
  // At an org's own address there is no NextAuth session: the visitor's
  // credential is the API's session cookie, forwarded and nothing else.
  const customHost = isCustomHostRequest(req.headers);
  const customCookie = customHost ? customSessionCookieHeader(req.headers.get('cookie')) : undefined;
  const { session, cookies: sessionCookies } = customHost
    ? { session: null, cookies: [] as CookieWrite[] }
    : await resolveRouteSession(req);
  const tSession = trace ? Date.now() : 0;

  const suffix = pathSegments.join('/');
  const qs = req.nextUrl.search;

  // Reject path traversal before ANY allowlist matching. Next hands
  // catch-all segments over percent-decoded, so a caller can smuggle
  // '..' (sent as %2e%2e) or a '/' inside one segment (sent as %2f);
  // once joined into the upstream URL those collapse into a
  // DIFFERENT /api path than the one the regexes below inspected,
  // letting an anonymous request walk out of the public allowlist
  // into arbitrary /api endpoints. We re-split the joined suffix so
  // segments introduced by an embedded decoded '/' are checked too.
  // No legitimate client sends dot or empty segments, so a flat 400
  // is safe for authenticated callers as well.
  // Backslashes, `?`, `#` and control characters are refused for the
  // same reason: WHATWG URL reinterprets each of them (see
  // isUnsafePathSegment).
  if (hasUnsafePathSegment(suffix)) {
    return {
      response: NextResponse.json({ message: 'Bad request' }, { status: 400 }),
      cookies: sessionCookies,
    };
  }

  // The session cookie becomes a bearer below, so a state-changing
  // request must come from this origin. SameSite=Lax alone lets any
  // same-site page (another app on the NAS IP, a sibling subdomain)
  // POST a plain form here.
  if (isCrossOriginMutation(req.method, req.headers)) {
    return {
      response: NextResponse.json(
        { message: 'Cross-origin request refused' },
        { status: 403 },
      ),
      cookies: sessionCookies,
    };
  }

  // #195: a session whose Keycloak refresh has failed still carries
  // the last access token it ever minted, plus an error flag (see
  // refreshAccessToken in lib/auth.ts). Forwarding that dead bearer
  // is worse than forwarding nothing: strict routes 401, and the
  // optional-auth byte-serving routes (tile-layer / point-cloud
  // file) silently downgrade the caller to anonymous, so org-only
  // layers 404 while the public parts of the page keep working and
  // the UI still shows the user as signed in. Treat the session as
  // signed out instead: GETs fall through the same public allowlist
  // an anonymous visitor uses, and everything else gets an explicit
  // session-expired 401 the client can surface.
  const sessionStale = isSessionStale(session);
  const sessionToken = sessionStale ? undefined : session?.accessToken;
  if (sessionStale) warnStaleSession(req.method, suffix);
  // The server-side print's headless page has no session. On its
  // layer reads it sends a per-job credential instead, which stands
  // in for the bearer on those GET routes only. A real session wins.
  const accessToken = customHost
    ? undefined
    : (sessionToken ??
      printReadBearer(
        req.method,
        suffix,
        req.headers.get(PRINT_READ_HEADER),
      ) ??
      undefined);
  // A custom-address visitor with a session counts as signed in. The API
  // decides whether the cookie still lives (401 when it does not).
  const signedIn = Boolean(accessToken) || customCookie !== undefined;

  // #307: when an anonymous visitor opens a publicly-shared viewer,
  // the runtime makes client-side fetches for layer features and
  // map item metadata. Without a session we'd 401 here; instead,
  // for a small allowlist of GET paths we rewrite to the public
  // surface and forward without auth. portal-api enforces
  // access='public' on those endpoints.
  const publicRewrite =
    !signedIn && req.method === 'GET'
      ? publicRewriteForAnonymousGet(suffix)
      : null;

  // #146: tiny allowlist for anonymous POSTs (currently just
  // /feedback). portal-api has @Public() on the matching route
  // and rate-limits per IP + honeypot internally.
  const allowAnonymousPost =
    !signedIn && req.method === 'POST' && isAnonymousPostAllowed(suffix);

  // #154 / R3-anonymous-markup: anon create/edit/delete on drawing
  // sets when the map opt-in flag is on. portal-api enforces the
  // flag + cookie ownership; promote and the settings toggle stay
  // out of this allowlist.
  const allowAnonymousDrawingMutation =
    !signedIn && isAnonymousDrawingMutationAllowed(suffix, req.method);

  if (
    !signedIn &&
    !publicRewrite &&
    !allowAnonymousPost &&
    !allowAnonymousDrawingMutation
  ) {
    // `code` lets clients distinguish "never signed in" from "your
    // sign-in decayed"; the header swaps to Sign in off the
    // session object itself, but API consumers (QGIS plugin, tests)
    // get an honest machine-readable reason too.
    return {
      response: NextResponse.json(
      sessionStale
        ? { message: 'Unauthorized', code: 'session-expired' }
        : { message: 'Unauthorized' },
      { status: 401 },
    ),
      cookies: sessionCookies,
    };
  }

  const effectiveSuffix = publicRewrite ?? suffix;
  const target = `${API_BASE}/api/${effectiveSuffix}${qs}`;

  // Preserve the full Content-Type header. Multipart uploads carry a
  // boundary in the value (e.g. `multipart/form-data; boundary=----x`)
  // and strip-to-"application/json" corrupts them.
  const headers: Record<string, string> = {};
  if (accessToken) {
    headers.authorization = `Bearer ${accessToken}`;
  }
  // Forward Cookie so portal-api can mint/read the anon drawing
  // session (`gg_anon_drawing`) on public markup writes. Harmless
  // for other routes: portal-api ignores portal-web session cookies.
  // At an org's own address the web app's NextAuth cookies stay behind
  // (the API refuses them there), and the browser's Origin and
  // Referer go with it so the API can check unsafe requests itself.
  const cookie = customHost ? cookiesForCustomHost(req.headers.get('cookie')) : req.headers.get('cookie');
  if (cookie) headers.cookie = cookie;
  if (customHost) Object.assign(headers, originHeaders(req.headers));
  const ct = req.headers.get('content-type');
  if (ct) headers['content-type'] = ct;
  // Editor runtime sends `x-editor-id` on every write so the API can
  // apply the Editor item's per-target policy as a defense-in-depth
  // gate over the existing data_layer share-edit check. Forward it
  // through the BFF unchanged. Custom headers are namespaced under
  // x-* so we keep the allowlist explicit rather than blanket-
  // forwarding everything.
  const editorId = req.headers.get('x-editor-id');
  if (editorId) headers['x-editor-id'] = editorId;
  // One id for this attempt. portal-api keeps it when it is a safe
  // token and puts the same value on the error JSON and in its log.
  const requestId = mintRequestId();
  headers['x-request-id'] = requestId;
  // Routed by address, tell portal-api which address this came in on.
  Object.assign(headers, forwardAddressHeaders(req.headers));
  // Field deployment runtime sends `x-data-collection-id` on every
  // write so the API can fire the data_collection_feature_created
  // notification (#229). Same allowlist pattern as x-editor-id.
  const dataCollectionId = req.headers.get('x-data-collection-id');
  if (dataCollectionId) headers['x-data-collection-id'] = dataCollectionId;
  // The browser field app marks a replay of a record it queued offline (see OFFLINE_REPLAY_HEADER in
  // offline-sync.ts); portal-api reads it to accept such a record for a pick list built from existing values.
  if (req.headers.get('x-gratis-offline-replay') === '1') headers['x-gratis-offline-replay'] = '1';
  // Forward X-Forwarded-For so portal-api can see the real client
  // IP (Caddy puts it on the incoming request; without this hop
  // portal-api would see portal-web's container IP, which is
  // useless for per-IP rate limiting on public endpoints like
  // /feedback, #146).
  const xff = req.headers.get('x-forwarded-for');
  if (xff) headers['x-forwarded-for'] = xff;
  // Forward Range so byte-serving endpoints work through the BFF.
  // The pmtiles / cog protocol plugins and the COPC reader (#179)
  // issue many small ranged reads against /tile-layer/:id/file,
  // /point-cloud/:id/file, and /storage/private/...; without this
  // header the upstream returns 200 with the ENTIRE multi-GB file
  // for every nibble the client asked for. If-Range rides along so
  // a replaced file invalidates cleanly rather than serving mixed
  // halves.
  const range = req.headers.get('range');
  if (range) headers.range = range;
  const ifRange = req.headers.get('if-range');
  if (ifRange) headers['if-range'] = ifRange;
  // The tile handlers answer 304 to a matching If-None-Match. Without
  // forwarding it every revalidation of a cached tile was sent again
  // in full.
  const ifNoneMatch = req.headers.get('if-none-match');
  if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;

  // Stream-forward the request body instead of buffering the full
  // payload into a single ArrayBuffer. Buffering blew up on large
  // ingest uploads (a 200 MB shapefile would allocate 200 MB in the
  // BFF and another 200 MB in fetch's internal copy before sending,
  // sometimes oom-ing portal-web). Streaming keeps memory flat.
  // `duplex: 'half'` is required by undici/fetch when the request
  // body is a ReadableStream; without it Node throws "RequestInit:
  // duplex option is required when sending a body".
  const init: RequestInit & { duplex?: 'half' } = {
    method: req.method,
    headers,
    cache: 'no-store',
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req.body;
    init.duplex = 'half';
  }

  // Forward client aborts upstream. Without this, when the browser
  // cancels its request the BFF still waits for portal-api to
  // finish (and portal-api still holds a Prisma connection). On a
  // slow page-revisit pattern that means each abandoned request
  // serialises behind the previous one's still-running query.
  init.signal = req.signal;

  // Long-running ingest / export endpoints get a 15 min budget.
  // Everything else falls through to the built-in 30 s defaults so a
  // misbehaving upstream still fails fast.
  let upstream: Response;
  try {
    upstream = isLongRunningPath(suffix)
      ? await longRunningFetch(target, init)
      : await fetch(target, init);
  } catch (err) {
    const reason = fetchFailureReason(err);
    // The browser gets a sentence and the id. The reason (a refused
    // connection, a DNS failure) stays in this log.
    console.error(
      `[bff] ${requestId} ${req.method} /api/${suffix} failed: ${reason}`,
    );
    return {
      response: NextResponse.json(
      {
        message: 'The portal API could not be reached.',
        statusCode: 502,
        requestId,
      },
      { status: 502, headers: { 'x-request-id': requestId } },
      ),
      cookies: sessionCookies,
    };
  }
  const tUpstream = trace ? Date.now() : 0;
  // Stream-pass the response body so the browser receives bytes the
  // moment portal-api flushes them. The previous arrayBuffer() round-
  // trip buffered the entire body before forwarding, which is fatal
  // for NDJSON streams (#103 per-batch ingest progress) -- the client
  // would never see progress events until the entire ingest
  // completed. Stream-pass also drops a redundant memory copy of
  // every download from portal-api through the BFF.
  //
  // We forward Content-Type unchanged (NDJSON / event-stream /
  // application/json all flow through). Transfer-Encoding is decided
  // by Next.js based on the body type; a ReadableStream becomes
  // chunked transfer automatically.
  if (trace) {
    // eslint-disable-next-line no-console
    console.log(
      `[bff] ${req.method} /api/${suffix}${qs} ` +
        `session=${tSession - t0}ms upstream=${tUpstream - tSession}ms ` +
        `(streaming through)`,
    );
  }
  // Bust the Next.js Router Cache for the items list (and the
  // specific item detail page when present) after any successful
  // mutating call on an `items/...` path.  Without this, a thumbnail
  // / title edit only shows up in /items after the 30s default cache
  // window expires; users edit, navigate back, and stare at a stale
  // card thinking nothing happened.
  //
  // Cheap and best-effort: revalidatePath only invalidates the
  // server-side render cache; subsequent navigations re-render the
  // page server-side from a fresh apiFetch (which is already
  // `cache: 'no-store'`).
  if (
    upstream.ok &&
    (req.method === 'POST' ||
      req.method === 'PATCH' ||
      req.method === 'PUT' ||
      req.method === 'DELETE') &&
    /^items(\/|$)/.test(suffix)
  ) {
    revalidatePath('/items');
    const idMatch = /^items\/([^/]+)/.exec(suffix);
    if (idMatch?.[1]) {
      revalidatePath(`/items/${idMatch[1]}`);
      revalidatePath(`/items/${idMatch[1]}/edit`);
    }
  }
  const outHeaders = new Headers();
  outHeaders.set(
    'content-type',
    upstream.headers.get('content-type') ?? 'application/json',
  );
  // No-cache + no-transform mirrors what portal-api set on the
  // streaming response, so an intermediate Caddy or browser
  // cache doesn't try to coalesce the chunks.
  const cacheControl = upstream.headers.get('cache-control');
  if (cacheControl) outHeaders.set('cache-control', cacheControl);
  // Download endpoints (layer CSV / GeoParquet exports) mark
  // themselves `attachment; filename=...`; without forwarding
  // this the browser loses the server-chosen filename and
  // save-as behavior.
  const contentDisposition = upstream.headers.get('content-disposition');
  if (contentDisposition) {
    outHeaders.set('content-disposition', contentDisposition);
  }
  // Byte-serving headers for ranged reads (see the Range
  // forwarding note on the request side). Status is already
  // mirrored, so a 206 arrives as a 206; without Content-Range
  // the client cannot place the slice, and without ETag /
  // Accept-Ranges the reader disables range mode entirely.
  // Protective headers portal-api sets per response (the proxies'
  // sandbox CSP, thumbnail.svg's script-free CSP, nosniff). Dropping
  // them would put a proxied document under the page CSP, which
  // allows inline script.
  for (const [name, value] of securityResponseHeaders(
    upstream.headers,
    PAGE_CSP,
  )) {
    outHeaders.set(name, value);
  }
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) outHeaders.set('content-range', contentRange);
  const acceptRanges = upstream.headers.get('accept-ranges');
  if (acceptRanges) outHeaders.set('accept-ranges', acceptRanges);
  const etag = upstream.headers.get('etag');
  if (etag) outHeaders.set('etag', etag);
  // Set on the tile handlers' 503 when their cache is saturated, so
  // the client backs off instead of retrying at once.
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) outHeaders.set('retry-after', retryAfter);
  const contentLength = upstream.headers.get('content-length');
  if (contentLength) outHeaders.set('content-length', contentLength);
  // Paged list endpoints report the total row count here so the
  // browser can page without an envelope around the JSON array.
  const totalCount = upstream.headers.get('x-total-count');
  if (totalCount) outHeaders.set('x-total-count', totalCount);
  // The print render reports layers it could not draw in these, next
  // to the PDF bytes, so the dialog can warn before download. Without
  // forwarding them the warning never reaches the browser.
  for (const name of [
    'x-print-incomplete-count',
    'x-print-incomplete-unfinished',
    'x-print-incomplete-layers',
    'x-print-out-of-range-count',
    'x-print-out-of-range-layers',
  ]) {
    const value = upstream.headers.get(name);
    if (value) outHeaders.set(name, value);
  }
  // Cursor-paged lists (comment threads) say where the next page
  // starts here, for the same reason.
  const nextCursor = upstream.headers.get('x-next-cursor');
  if (nextCursor) outHeaders.set('x-next-cursor', nextCursor);
  outHeaders.set(
    'x-request-id',
    upstream.headers.get('x-request-id') ?? requestId,
  );
  // #154: portal-api mints `gg_anon_drawing` on anon markup writes.
  // Forward every Set-Cookie so the browser keeps the session.
  const setCookies =
    typeof upstream.headers.getSetCookie === 'function'
      ? upstream.headers.getSetCookie()
      : [];
  for (const c of setCookies) {
    outHeaders.append('set-cookie', c);
  }

  return {
    response: new NextResponse(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    }),
    cookies: sessionCookies,
  };
}

// Next 15 changed Route Handler params from a sync object to a
// Promise.  We await it on the way in; the rest of the file is
// unchanged.  Sync-shape backward-compat is gone in 15+, so this
// is mandatory for build, not a deprecation warning.
type RouteCtx = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, ctx: RouteCtx) {
  const { path } = await ctx.params;
  return forward(req, path);
}
export async function POST(req: NextRequest, ctx: RouteCtx) {
  const { path } = await ctx.params;
  return forward(req, path);
}
export async function PUT(req: NextRequest, ctx: RouteCtx) {
  const { path } = await ctx.params;
  return forward(req, path);
}
export async function PATCH(req: NextRequest, ctx: RouteCtx) {
  const { path } = await ctx.params;
  return forward(req, path);
}
export async function DELETE(req: NextRequest, ctx: RouteCtx) {
  const { path } = await ctx.params;
  return forward(req, path);
}
