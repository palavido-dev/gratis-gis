// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Finding and rewriting storage object keys and ids inside JSON.
 *
 * Item settings, thumbnails, form answers and the like name stored
 * objects by key (`item-file/o/<org>/<uuid>`, or the older
 * `item-file/<uuid>`), either bare or inside a URL. The archive has to
 * find every such key to carry the object, and the importer has to
 * point each one at the object's new key.
 */

/** Kinds of object an archive carries. Offline packages, exports, embeddings and the like are rebuilt. */
export const ARCHIVED_OBJECT_KINDS: readonly string[] = [
  'feature-attachment',
  'item-file',
  'item-tile-layer',
  'item-point-cloud',
  'item-thumb',
  'group-thumb',
  'user-avatar',
  'org-hero',
  'map-icon',
];

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const KINDS = ARCHIVED_OBJECT_KINDS.join('|');
const KEY_SOURCE = `(?:${KINDS})/(?:o/${UUID}/)?${UUID}(?:\\.png)?`;
const BOUNDARY = '(?<![A-Za-z0-9_-])';

/** A key anywhere in a string, not glued to other name characters. */
const KEY_RE = new RegExp(`${BOUNDARY}${KEY_SOURCE}(?![A-Za-z0-9_-])`, 'g');
/** A key or a bare uuid, key first. */
const KEY_OR_UUID_RE = new RegExp(
  `${BOUNDARY}(?:${KEY_SOURCE}(?![A-Za-z0-9_-])|${UUID})(?![A-Za-z0-9_-])`,
  'g',
);
const UUID_RE_G = new RegExp(`${BOUNDARY}${UUID}(?![A-Za-z0-9_-])`, 'g');

export function keyKind(key: string): string {
  return key.slice(0, key.indexOf('/'));
}

/** Every object key named in `text`. */
export function findObjectKeys(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(KEY_RE)) out.push(m[0]);
  return out;
}

/** Every uuid named in `text`, lowercased. */
export function findUuids(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(UUID_RE_G)) out.push(m[0].toLowerCase());
  return out;
}

/** Walk any JSON value and call `fn` on every string in it. */
export function walkStrings(value: unknown, fn: (s: string) => void, depth = 0): void {
  if (typeof value === 'string') {
    fn(value);
    return;
  }
  if (depth > 60 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const v of value) walkStrings(v, fn, depth + 1);
    return;
  }
  for (const v of Object.values(value as Record<string, unknown>)) walkStrings(v, fn, depth + 1);
}

/** Every object key named anywhere in a JSON value. */
export function keysIn(value: unknown): string[] {
  const keys = new Set<string>();
  walkStrings(value, (s) => {
    for (const k of findObjectKeys(s)) keys.add(k);
  });
  return [...keys];
}

export interface Rewriter {
  /** Old object key to its new key and the URL that serves it. */
  objects: ReadonlyMap<string, { key: string; url: string }>;
  /** Old id (lowercase) to new id. */
  ids: ReadonlyMap<string, string>;
}

/**
 * Rewrite one string. A string that is exactly an old key becomes the
 * new key. A URL or path that ends in an old key becomes the new URL.
 * Any other key inside text is replaced in place. Ids inside the rest
 * are replaced too.
 */
export function rewriteString(s: string, r: Rewriter): string {
  const exact = r.objects.get(s);
  if (exact) return exact.key;
  // A URL or path whose last part is a key.
  const tail = s.match(new RegExp(`(${KEY_SOURCE})$`));
  if (tail && tail.index !== undefined && tail.index > 0 && s[tail.index - 1] === '/') {
    const hit = r.objects.get(tail[1]!);
    if (hit && /^(?:https?:\/\/|\/)[^\s?#]*$/.test(s)) return hit.url;
  }
  return s.replace(KEY_OR_UUID_RE, (m) => {
    const o = r.objects.get(m);
    if (o) return o.key;
    const id = r.ids.get(m.toLowerCase());
    return id ?? m;
  });
}

/** A copy of a JSON value with every string rewritten. Keys of objects are left alone. */
export function rewriteJson<T>(value: T, r: Rewriter, depth = 0): T {
  if (typeof value === 'string') return rewriteString(value, r) as unknown as T;
  if (depth > 60 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => rewriteJson(v, r, depth + 1)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = rewriteJson(v, r, depth + 1);
  }
  return out as T;
}
