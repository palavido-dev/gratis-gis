// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `launch={"args":["--enable-unsafe-swiftshader"]}`, URL-encoded.
 * Chrome 160 no longer falls back to software WebGL by itself, so
 * without it no map draws on a server with no GPU.
 */
const LAUNCH = 'launch=%7B%22args%22%3A%5B%22--enable-unsafe-swiftshader%22%5D%7D';

/** Paths where the Chromium service (infra/chromium) starts a Chrome for the connection. */
const SERVICE_PATHS = new Set(['/', '/chromium', '/chrome']);

/**
 * The CHROMIUM_WS_ENDPOINTS list, with the launch flag added to any
 * Chromium service URL that has no `launch` parameter. An operator's own
 * `launch` value, and a plain DevTools URL, are left as they are.
 */
export function chromiumEndpoints(raw = process.env.CHROMIUM_WS_ENDPOINTS): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map(withLaunchFlag);
}

function withLaunchFlag(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return endpoint;
  }
  if (!SERVICE_PATHS.has(url.pathname) || url.searchParams.has('launch')) return endpoint;
  // Appended as text so the token is not re-encoded.
  return `${endpoint}${endpoint.includes('?') ? '&' : '?'}${LAUNCH}`;
}
