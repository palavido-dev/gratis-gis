// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Document policy for portal pages. Shared by next.config.mjs and the
 * portal-api BFF route, which sets it itself (see PAGE_CSP_SOURCE).
 *
 * `script-src-attr 'none'` refuses inline event handlers. Next and
 * MapLibre still need inline scripts and blob workers, so `script-src`
 * stays loose on purpose. It does not allow eval: WebAssembly needs
 * only 'wasm-unsafe-eval'. The one thing in the portal that evaluates
 * strings is the DuckDB engine behind the Analyze panel, which loads its
 * spatial extension through Emscripten dynamic linking. That code runs
 * in a worker, and a worker follows the policy of its own script, not
 * the page's, so WORKER_CSP (below) gives eval to the bundled worker
 * scripts only. In `next dev`, webpack's source maps use eval, so the
 * page policy allows it there.
 * Tile and imagery hosts are chosen by the map author and may be
 * plain HTTP on a LAN, so images and connections allow http and
 * https rather than a host list.
 *
 * `worker-src` allows `data:` because geotiff, which decodes
 * imagery and elevation COGs for the map, starts its decoder workers
 * from a data: URL whenever a Buffer polyfill is bundled. Without it
 * every cog:// layer stays blank. script-src already allows inline
 * and blob scripts, so this opens nothing new.
 */
const DEV = process.env.NODE_ENV === 'development';

export const PAGE_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'self'",
  `script-src 'self' 'unsafe-inline' ${DEV ? "'unsafe-eval' " : ''}'wasm-unsafe-eval' blob:`,
  "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  "media-src 'self' blob: https: http:",
  "connect-src 'self' https: http: ws: wss: blob: data:",
  "worker-src 'self' blob: data:",
  "frame-src 'self' blob:",
].join('; ');

/**
 * next.config `headers()` source for PAGE_CSP: every path except the
 * BFF under /api/portal/ and the custom app runtime. Next drops a
 * route handler's header when the config already set one of the same
 * name, so a config CSP on the BFF would silently replace the
 * stricter policy portal-api sends with a proxied document. The BFF
 * applies PAGE_CSP itself whenever the upstream sends none.
 *
 * The app runtime (/items/:id/custom/run) gets its policy from the
 * middleware instead: PAGE_CSP plus the admin's allowed embed sites in
 * frame-src (lib/app-runtime-csp.ts). A config header there would
 * win over it and block every Embed widget.
 */
export const PAGE_CSP_SOURCE =
  '/:path((?!api/portal/|items/[0-9a-fA-F-]+/custom/run(?:/|$)).*)';

/**
 * Policy sent with the bundled script files under /_next/static/chunks.
 * A classic script ignores the policy on its own response, so this
 * changes nothing for pages. It matters only when one of those files is
 * started as a worker, where it is the worker's policy: the DuckDB
 * worker gets eval, and nothing else does.
 */
export const WORKER_CSP = PAGE_CSP.replace(
  "'wasm-unsafe-eval'",
  "'unsafe-eval' 'wasm-unsafe-eval'",
);

export const WORKER_CSP_SOURCE = '/_next/static/chunks/:path*';
