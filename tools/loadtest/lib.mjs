// SPDX-License-Identifier: AGPL-3.0-or-later
// Small helpers shared by seed.mjs and cleanup.mjs. No dependencies; needs Node 20 or newer.

import { readFileSync } from 'node:fs';

export function parseArgs(argv, spec) {
  const out = {};
  for (const [k, v] of Object.entries(spec)) out[k] = v.default;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    const name = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const def = spec[name];
    if (!def) throw new Error(`Unknown option: ${a}`);
    if (def.flag) out[name] = true;
    else {
      const val = argv[++i];
      if (val === undefined) throw new Error(`${a} needs a value`);
      out[name] = def.number ? Number(val) : val;
    }
  }
  return out;
}

/** The first key in a file of keys (one per line, # comments allowed). */
export function readKeys(path) {
  const keys = readFileSync(path, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (keys.length === 0) throw new Error(`No keys in ${path}`);
  return keys;
}

export class Api {
  constructor({ base, key }) {
    this.base = base.replace(/\/+$/, '');
    this.key = key;
  }

  async req(method, path, body) {
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.key}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if ((res.status !== 429 && res.status !== 503) || attempt >= 5) break;
      const wait = Number(res.headers.get('retry-after')) || 2 ** (attempt + 1);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    if (!res.ok) {
      const msg = json && typeof json === 'object' ? (json.message ?? JSON.stringify(json)) : String(json);
      throw new Error(`${method} ${path} -> ${res.status}: ${String(msg).slice(0, 300)}`);
    }
    return json;
  }

  get = (p) => this.req('GET', p);
  post = (p, b) => this.req('POST', p, b);
  del = (p) => this.req('DELETE', p);
}

export function uuid() {
  return crypto.randomUUID();
}

/** Stop unless the named host is exactly the host in the base URL. Typed by hand, so a wrong target is hard to hit by accident. */
export function confirmHost(base, confirm, what) {
  const host = new URL(base).host;
  if (!confirm || confirm.toLowerCase() !== host.toLowerCase()) {
    console.error(`${what} needs --confirm-host ${host} to show it is the server you mean (got ${confirm ? `"${confirm}"` : 'nothing'}).`);
    process.exit(2);
  }
}

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An item id from the server, accepted only if it is a UUID, since it ends up in a URL path and a file. */
export function itemId(value) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new Error('The server returned an item id that is not a UUID.');
  return value.toLowerCase();
}
