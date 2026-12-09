// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discovery documents for connecting AI assistants. They live at fixed
 * paths outside the `/api` prefix (RFC 8414, RFC 9728), so every place
 * that sets the prefix excludes these.
 */
export const OAUTH_WELL_KNOWN_PATHS: readonly string[] = [
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
];
