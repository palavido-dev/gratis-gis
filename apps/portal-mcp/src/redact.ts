// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Secrets the portal adds to a response for its own web app that must
 * never reach a model.
 *
 * A keyed basemap (imagery from a provider that charges per key) comes
 * back to an org member with `resolvedTileUrl` / `resolvedStyleUrl`,
 * the template with the org's provider key filled in. The browser needs
 * that; an AI client does not, and anything it reads can end up in a
 * transcript or be repeated by a prompt-injected agent. Every portal
 * response passes through here before a tool sees it, so no tool can
 * forget.
 */
const SERVER_FILLED_KEYS: ReadonlySet<string> = new Set([
  'resolvedTileUrl',
  'resolvedStyleUrl',
]);

export function redactPortalSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactPortalSecrets);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SERVER_FILLED_KEYS.has(k)) continue;
      out[k] = redactPortalSecrets(v);
    }
    return out;
  }
  return value;
}
