// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PDF map books are switched on with PORTAL_MAP_BOOKS_ENABLED=1. Off by
 * default: the API refuses every map book route and portal-info tells
 * the web app not to offer the tool. One read, shared by both.
 */
export function isMapBooksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.PORTAL_MAP_BOOKS_ENABLED?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}
