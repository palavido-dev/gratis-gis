// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal portal API client for the demo seed. Reads the API key from the
// environment or a file and never prints it.

export class Api {
  constructor({ base, key, dryRun = false, log = console.log }) {
    this.base = base.replace(/\/+$/, '');
    this.key = key;
    this.dryRun = dryRun;
    this.log = log;
  }

  async req(method, path, body, { raw = false, headers = {} } = {}) {
    if (this.dryRun && method === 'GET') return { items: [] };
    if (this.dryRun) {
      this.log(`  [dry run] ${method} ${path}`);
      return { dryRun: true };
    }
    // The API allows 300 requests a minute per address. Wait and retry a 429
    // or 503 (using Retry-After when it is sent) instead of failing the run.
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.key}`,
          ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      });
      if ((res.status !== 429 && res.status !== 503) || attempt >= 4) break;
      const wait = Number(res.headers.get('retry-after')) || 2 ** (attempt + 1);
      this.log(`  waiting ${wait}s (${res.status})`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
    const textBody = await res.text();
    let json;
    try { json = textBody ? JSON.parse(textBody) : null; } catch { json = textBody; }
    if (!res.ok) {
      const msg = typeof json === 'object' && json ? (json.message ?? JSON.stringify(json)) : String(json);
      throw new Error(`${method} ${path} -> ${res.status}: ${String(msg).slice(0, 400)}`);
    }
    return json;
  }

  get = (p) => this.req('GET', p);
  post = (p, b) => this.req('POST', p, b);
  patch = (p, b) => this.req('PATCH', p, b);
  del = (p, b) => this.req('DELETE', p, b);

  /** The caller's own item of this type with exactly this title, or null. */
  async countFeatures(itemId, layerKey) {
    const res = await this.get(`/items/${itemId}/layers/${layerKey}/features?limit=1`);
    return Array.isArray(res?.features) ? res.features.length : 0;
  }

  async findItem(type, title) {
    const q = new URLSearchParams({ mine: 'true', type, q: title, limit: '100' });
    const res = await this.get(`/items?${q}`);
    const list = Array.isArray(res) ? res : (res.items ?? []);
    return list.find((i) => i.title === title && !i.deletedAt) ?? null;
  }

  /** Create the item, or update the existing one so reruns converge. */
  async upsertItem(type, { title, description, tags, data, access }, { replaceData = true, renameFrom } = {}) {
    let existing = await this.findItem(type, title);
    let renaming = false;
    if (!existing && renameFrom) {
      existing = await this.findItem(type, renameFrom);
      renaming = Boolean(existing);
    }
    if (existing) {
      const full = await this.get(`/items/${existing.id}`);
      const body = { description, tags, access };
      if (renaming) body.title = title;
      // Leave the data alone when it already matches, so a rerun does not make
      // a new version of every form for nothing.
      if (replaceData && stable(full.data) !== stable(data)) body.data = data;
      this.log(`  update ${type} "${title}"`);
      await this.patch(`/items/${existing.id}`, { ...body, expectedUpdatedAt: full.updatedAt });
      return { id: existing.id, existed: true };
    }
    this.log(`  create ${type} "${title}"`);
    const created = await this.post('/items', { type, title, description, tags, data, access });
    return { id: created.id ?? 'dry-run-id', existed: false };
  }
}

/** JSON with sorted keys, for comparing two data blobs. */
function stable(value) {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
      : v);
}
