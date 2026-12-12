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
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.key}`,
        ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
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
  async findItem(type, title) {
    const q = new URLSearchParams({ mine: 'true', type, q: title, limit: '100' });
    const res = await this.get(`/items?${q}`);
    const list = Array.isArray(res) ? res : (res.items ?? []);
    return list.find((i) => i.title === title && !i.deletedAt) ?? null;
  }

  /** Create the item, or update the existing one so reruns converge. */
  async upsertItem(type, { title, description, tags, data, access }, { replaceData = true } = {}) {
    const existing = await this.findItem(type, title);
    if (existing) {
      const full = await this.get(`/items/${existing.id}`);
      const body = { description, tags, access };
      if (replaceData) body.data = data;
      this.log(`  update ${type} "${title}"`);
      await this.patch(`/items/${existing.id}`, { ...body, expectedUpdatedAt: full.updatedAt });
      return { id: existing.id, existed: true };
    }
    this.log(`  create ${type} "${title}"`);
    const created = await this.post('/items', { type, title, description, tags, data, access });
    return { id: created.id ?? 'dry-run-id', existed: false };
  }
}
