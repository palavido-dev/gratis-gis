// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PDF map books are on by default. An operator turns them off with
 * PORTAL_MAP_BOOKS_ENABLED=0 (or false, no, off): the API then refuses
 * every map book route and portal-info tells the web app not to offer
 * the tool. One read, shared by both.
 */
export function isMapBooksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.PORTAL_MAP_BOOKS_ENABLED?.trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'no' || v === 'off');
}
