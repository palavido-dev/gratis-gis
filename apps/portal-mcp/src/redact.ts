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

const SECRET_PARAM = /key|token|secret|sig|auth|password|credential/i;

/**
 * An http(s) URL string with credentials removed: userinfo, and query
 * parameters whose name looks like a secret. A parameter whose value is
 * only a `{placeholder}` stays (it is a template, not a key). The rest
 * of the string is kept byte for byte so `{z}/{x}/{y}` templates survive.
 */
export function stripSecretsInUrlString(raw: string): string {
  if (!/^https?:\/\//i.test(raw)) return raw;
  let out = raw.replace(/^(https?:\/\/)[^/?#@]*@/i, '$1');
  const q = out.indexOf('?');
  if (q < 0) return out;
  const hash = out.indexOf('#', q);
  const query = out.slice(q + 1, hash < 0 ? undefined : hash);
  const tail = hash < 0 ? '' : out.slice(hash);
  const kept = query.split('&').filter((pair) => {
    const eq = pair.indexOf('=');
    const name = decodeURIComponentSafe(eq < 0 ? pair : pair.slice(0, eq));
    const val = eq < 0 ? '' : pair.slice(eq + 1);
    return !SECRET_PARAM.test(name) || /^\{[^{}]*\}$/.test(decodeURIComponentSafe(val));
  });
  out = out.slice(0, q) + (kept.length > 0 ? `?${kept.join('&')}` : '') + tail;
  return out;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function redactPortalSecrets(value: unknown): unknown {
  if (typeof value === 'string') return stripSecretsInUrlString(value);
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
