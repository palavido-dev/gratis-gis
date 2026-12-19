// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Isolation cases that do not fit one row of the route table: the
// harness checking itself, signed-in and signed-out portal info, the
// per-org embed origins, boundary clips, map extents, map references
// and the realtime socket. Each case returns a verdict; KNOWN_GAPS
// keys for these start with `topic:`.

import WebSocket from 'ws';

import type { TenancyMode } from '../../common/tenancy.js';
import { orgBaseUrl } from '../../common/tenant-host.js';
import { changedTables, fingerprint } from './fingerprint.js';
import { AppModule } from '../../app.module.js';
import { discoverRoutes } from './route-discovery.js';
import { STORAGE_TOPICS } from './storage-topics.js';
import { AREAS, LAYER_ID, api, hostOf, mapLayer, tokenFor, type ApiResult } from './seed.js';
import type { SuiteState, Verdict } from './suite.js';

type Topic = {
  name: string;
  modes: TenancyMode[];
  run(state: SuiteState): Promise<Verdict>;
};

const BOTH: TenancyMode[] = ['single', 'multi'];

const short = (r: ApiResult): string => `${r.status} ${r.text.slice(0, 160).replace(/\s+/g, ' ')}`;

function verdict(problems: string[]): Verdict {
  return { ok: problems.length === 0, problems };
}

function asKey(token: string): { token: string } {
  return { token };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** The stored bbox of an item, read by its owner, after background refreshes settle. */
async function bboxOf(state: SuiteState, owner: { token: string }, id: string): Promise<number[]> {
  let last: number[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await api(state.app.baseUrl, owner, 'GET', `/api/items/${id}`);
    last = ((r.body as { bbox?: number[] } | undefined)?.bbox ?? []).map(Number);
    if (last.length === 4) return last;
    await sleep(150);
  }
  return last;
}

function covers(bbox: number[], point: readonly number[]): boolean {
  if (bbox.length !== 4) return false;
  const [w, s, e, n] = bbox as [number, number, number, number];
  return point[0]! >= w && point[0]! <= e && point[1]! >= s && point[1]! <= n;
}

function square(center: readonly number[], half: number): unknown {
  const [x, y] = center as [number, number];
  return {
    type: 'Polygon',
    coordinates: [
      [
        [x - half, y - half],
        [x + half, y - half],
        [x + half, y + half],
        [x - half, y + half],
        [x - half, y - half],
      ],
    ],
  };
}

function featureCount(r: ApiResult): number {
  const fc = r.body as { features?: unknown[] } | undefined;
  return Array.isArray(fc?.features) ? fc.features.length : -1;
}

async function createItem(
  state: SuiteState,
  who: { token: string },
  body: Record<string, unknown>,
): Promise<{ res: ApiResult; id: string | null }> {
  const res = await api(state.app.baseUrl, who, 'POST', '/api/items', body);
  const id = res.status < 300 ? ((res.body as { id?: string }).id ?? null) : null;
  return { res, id };
}

function mapData(layerItemId: string): Record<string, unknown> {
  return { layers: [mapLayer('l1', layerItemId)] };
}

/** Open a socket and report whether the server let it join (sent a roster) or closed it. */
async function joinRoom(
  baseUrl: string,
  mapId: string,
  ticket: string,
  headers: Record<string, string> = {},
): Promise<'joined' | 'closed'> {
  const url = `${baseUrl.replace('http', 'ws')}/api/realtime/ws?mapId=${encodeURIComponent(mapId)}&ticket=${encodeURIComponent(ticket)}`;
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    const done = (v: 'joined' | 'closed'): void => {
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      ws.terminate();
      resolve(v);
    };
    const timer = setTimeout(() => done('closed'), 3000);
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string };
      if (msg.type === 'roster') done('joined');
    });
    ws.on('close', () => done('closed'));
    ws.on('error', () => done('closed'));
  });
}

async function ticketFor(
  state: SuiteState,
  who: { token: string },
  mapId: string,
): Promise<string | null> {
  const r = await api(
    state.app.baseUrl,
    who,
    'POST',
    `/api/realtime/maps/${mapId}/presence/ticket`,
    {},
  );
  return r.status < 300 ? ((r.body as { ticket?: string }).ticket ?? null) : null;
}

export const TOPICS: Topic[] = [
  {
    name: 'harness: each test identity resolves to its own org',
    modes: BOTH,
    async run({ app, fx }) {
      const p: string[] = [];
      for (const org of [fx.A, fx.B]) {
        const r = await api(app.baseUrl, org.users.viewer, 'GET', '/api/users/me');
        if ((r.body as { orgId?: string } | undefined)?.orgId !== org.orgId)
          p.push(`${org.key}: ${short(r)}`);
      }
      const anon = await api(app.baseUrl, null, 'GET', '/api/items');
      if (anon.status !== 401)
        p.push(`signed out on a private route: expected 401, got ${anon.status}`);
      return verdict(p);
    },
  },
  {
    name: 'harness: a token naming another org cannot move a user there',
    modes: ['multi'],
    async run({ app, fx }) {
      const u = fx.A.users.viewer;
      const forged = tokenFor(u, fx.B.slug);
      const r = await api(app.baseUrl, asKey(forged), 'GET', '/api/users/me');
      const again = await api(app.baseUrl, u, 'GET', '/api/users/me');
      const p: string[] = [];
      if (r.status !== 401) p.push(`expected 401, got ${short(r)}`);
      if ((again.body as { orgId?: string } | undefined)?.orgId !== fx.A.orgId)
        p.push('the user changed org');
      return verdict(p);
    },
  },
  {
    name: 'harness: the fingerprint sees a change made by the owning org',
    modes: BOTH,
    async run({ app, fx, pool }) {
      const before = await fingerprint(pool, fx.A.orgId);
      const id = fx.A.items['file:org']!;
      const r = await api(app.baseUrl, fx.A.users.admin, 'PATCH', `/api/items/${id}`, {
        title: 'Touched by A',
      });
      const changed = changedTables(before, await fingerprint(pool, fx.A.orgId));
      const p: string[] = [];
      if (r.status !== 200) p.push(`A's own edit failed: ${short(r)}`);
      if (!changed.includes('item'))
        p.push(`the item table did not change (${changed.join(', ')})`);
      return verdict(p);
    },
  },
  {
    name: 'harness: API keys get the same answers through the real key check',
    modes: BOTH,
    async run({ app, fx }) {
      const p: string[] = [];
      const keyA = asKey(fx.A.apiKeyToken!);
      const keyB = asKey(fx.B.apiKeyToken!);
      const id = fx.A.items['data_layer:private']!;
      const own = await api(app.baseUrl, keyA, 'GET', `/api/items/${id}`);
      const other = await api(app.baseUrl, keyB, 'GET', `/api/items/${id}`);
      const list = await api(app.baseUrl, keyB, 'GET', '/api/items');
      if (own.status !== 200) p.push(`A's key on A's item: ${short(own)}`);
      if (other.status !== 404) p.push(`B's key on A's item: expected 404, got ${short(other)}`);
      const leaks = fx.A.secrets.filter((s) => list.text.includes(s));
      if (leaks.length) p.push(`B's key listing saw A's data: ${leaks.join(', ')}`);
      return verdict(p);
    },
  },
  {
    name: 'harness: the route table matches the router the app registered',
    modes: BOTH,
    async run({ app }) {
      type Layer = { route?: { path: string; methods: Record<string, boolean> } };
      const express = app.app.getHttpAdapter().getInstance() as { router?: { stack: Layer[] } };
      const live = new Set<string>();
      for (const layer of express.router?.stack ?? []) {
        if (!layer.route) continue;
        // A handler for every method (`all`) is framework plumbing, not a route.
        if (Object.keys(layer.route.methods).length > 8) continue;
        const path = layer.route.path.replace(/\{\*[^}]*\}|\*[A-Za-z]+$/g, '*');
        for (const [m, on] of Object.entries(layer.route.methods)) {
          if (on && m !== '_all') live.add(`${m.toUpperCase()} ${path}`);
        }
      }
      const discovered = new Set(discoverRoutes(AppModule).map((r) => r.key));
      const missing = [...live].filter((k) => !discovered.has(k));
      const extra = [...discovered].filter((k) => !live.has(k));
      return verdict([
        ...(missing.length ? [`registered but not discovered: ${missing.join(', ')}`] : []),
        ...(extra.length ? [`discovered but not registered: ${extra.join(', ')}`] : []),
      ]);
    },
  },
  {
    name: "portal-info names the caller's own org",
    modes: BOTH,
    async run({ app, fx, mode }) {
      const p: string[] = [];
      const a = await api(app.baseUrl, fx.A.users.viewer, 'GET', '/api/portal-info');
      const b = await api(app.baseUrl, fx.B.users.viewer, 'GET', '/api/portal-info');
      const anon = await api(app.baseUrl, null, 'GET', '/api/portal-info');
      const name = (r: ApiResult): string | undefined =>
        (r.body as { name?: string } | undefined)?.name;
      // Single mode names the install's org for everyone, as before.
      const expectB = mode === 'multi' ? 'Isolation B' : 'Isolation A';
      if (name(a) !== 'Isolation A') p.push(`A: ${short(a)}`);
      if (name(b) !== expectB) p.push(`B: ${short(b)}`);
      if (mode === 'multi' && (name(anon) === 'Isolation A' || name(anon) === 'Isolation B')) {
        p.push(`signed out in multi mode named an org: ${short(anon)}`);
      }
      if (mode === 'single' && name(anon) !== 'Isolation A')
        p.push(`signed out in single mode: ${short(anon)}`);
      return verdict(p);
    },
  },
  {
    name: "embed origins are each org's own, and public only for the named org",
    modes: BOTH,
    async run({ app, fx, mode, hosts }) {
      const p: string[] = [];
      const put = await api(
        app.baseUrl,
        fx.A.users.admin,
        'PUT',
        '/api/admin/security/embed-origins',
        {
          origins: ['https://a-only.example.test'],
        },
      );
      if (put.status !== 200) p.push(`A set its origins: ${short(put)}`);
      const bAdmin = await api(
        app.baseUrl,
        fx.B.users.admin,
        'GET',
        '/api/admin/security/embed-origins',
      );
      if (mode === 'multi' && (bAdmin.status !== 200 || bAdmin.text.includes('a-only'))) {
        p.push(`B's admin list: ${short(bAdmin)}`);
      }
      if (mode === 'single' && bAdmin.status !== 403)
        p.push(`B's admin in single mode: ${short(bAdmin)}`);
      const pubA = await api(
        app.baseUrl,
        null,
        'GET',
        `/api/public/embed-origins?org=${fx.A.slug}`,
      );
      const pubB = await api(
        app.baseUrl,
        null,
        'GET',
        `/api/public/embed-origins?org=${fx.B.slug}`,
      );
      const none = await api(app.baseUrl, null, 'GET', '/api/public/embed-origins');
      if (!pubA.text.includes('a-only')) p.push(`?org=A: ${short(pubA)}`);
      // Single mode keeps one install-wide list, the same for every slug.
      if (mode === 'multi' && pubB.text.includes('a-only')) {
        p.push(`?org=B shows A's origins: ${short(pubB)}`);
      }
      if (mode === 'single' && !pubB.text.includes('a-only'))
        p.push(`single mode, ?org=B: ${short(pubB)}`);
      // Routed by address, the address names the org: org A's list here.
      if (mode === 'multi' && !hosts && none.status !== 404)
        p.push(`no ?org= in multi mode: ${short(none)}`);
      if (hosts && !none.text.includes('a-only')) p.push(`no ?org= at A's address: ${short(none)}`);
      return verdict(p);
    },
  },
  {
    // The lock hides another org's users and organization row. A public
    // item still names its owner and its org to anyone who may read the
    // item, and a public page that loses those names fails quietly.
    name: "a public item still names its owner and its org to a signed-out reader and to another org",
    modes: BOTH,
    async run({ app, fx, hosts }) {
      const p: string[] = [];
      const id = fx.A.items['data_layer:public'];
      const owner = fx.A.users.admin.username;
      if (!id) return verdict(['seed has no public data layer for org A']);
      // Routed by address, B's admin is at B's address, where `?org=A` is refused.
      const readers: Array<[string, { token: string } | null]> = [
        ['signed out', null],
        ...(hosts ? [] : ([["B's admin", fx.B.users.admin]] as Array<[string, { token: string }]>)),
        ["A's admin", fx.A.users.admin],
      ];
      for (const [label, who] of readers) {
        const one = await api(app.baseUrl, who, 'GET', `/api/public/items/${id}?org=${fx.A.slug}`);
        const o = (one.body as { owner?: { username?: string } } | undefined)?.owner;
        if (one.status !== 200 || o?.username !== owner) {
          p.push(`${label}: /public/items/:id owner: ${short(one)}`);
        }
        const baseId = fx.A.items['basemap:public'];
        const list = await api(app.baseUrl, who, 'GET', `/api/public/items?org=${fx.A.slug}&type=basemap`);
        const rows = (list.body as Array<{ id: string; owner?: { username?: string } }> | undefined) ?? [];
        const row = Array.isArray(rows) ? rows.find((r) => r.id === baseId) : undefined;
        if (list.status !== 200 || !row || row.owner?.username !== owner) {
          p.push(`${label}: /public/items list owner: ${short(list)}`);
        }
        const rec = await api(app.baseUrl, who, 'GET', `/api/public/ogc/records/${id}`);
        if (rec.status !== 200 || !rec.text.includes(owner)) {
          p.push(`${label}: record names no owner: ${short(rec)}`);
        }
        const cite = await api(app.baseUrl, who, 'GET', `/api/public/ogc/citation/${id}.bib`);
        if (cite.status !== 200 || !cite.text.includes(owner)) {
          p.push(`${label}: citation names no author: ${short(cite)}`);
        }
        const ld = await api(app.baseUrl, who, 'GET', `/api/public/ogc/citation/${id}.jsonld`);
        if (ld.status !== 200 || !ld.text.includes('"publisher"')) {
          p.push(`${label}: citation names no publisher: ${short(ld)}`);
        }
        const aard = await api(app.baseUrl, who, 'GET', `/api/public/ogc/aardvark/${id}.json`);
        if (aard.status !== 200 || !aard.text.includes('schema_provider_s') || aard.text.includes('"GratisGIS"')) {
          p.push(`${label}: aardvark provider is not the org: ${short(aard)}`);
        }
      }
      // The signed-in read of another org's public item names the owner too.
      if (!hosts) {
        const signed = await api(app.baseUrl, fx.B.users.admin, 'GET', `/api/items/${id}`);
        const so = (signed.body as { owner?: { username?: string } } | undefined)?.owner;
        if (signed.status !== 200 || so?.username !== owner) {
          p.push(`B's admin: /items/:id owner: ${short(signed)}`);
        }
      }
      return verdict(p);
    },
  },
  {
    name: "AGO connections: the operator's stay private until shared, and each org owns its own",
    modes: ['multi'],
    async run({ app, fx }) {
      const p: string[] = [];
      const base = '/api/admin/import-ago';
      const call = (who: { token: string }, method: string, path: string, body?: unknown) =>
        api(app.baseUrl, who, method, `${base}${path}`, body);
      const start = (who: { token: string }, id: string, slug: string) =>
        call(who, 'POST', '/oauth/start', {
          connectionId: id,
          // The sign-in returns to the address of the org it starts on.
          redirectUri: `${orgBaseUrl(slug)}/admin/migrations/from-ago/callback`,
        });
      const host = 'ago-operator.example.test';
      const made = await call(fx.OP.users.admin, 'POST', '/connections', {
        orgUrl: `https://${host}`,
        clientId: 'client-operator',
      });
      const id = (made.body as { id?: string } | undefined)?.id ?? '';
      if (made.status !== 201 || !id) {
        p.push(`operator creates a connection: ${short(made)}`);
        return verdict(p);
      }
      try {
        // Not shared yet: invisible to an org admin, by list and by id.
        for (const [who, label] of [
          [fx.A.users.admin, 'A'],
          [fx.B.users.admin, 'B'],
        ] as const) {
          const list = await call(who, 'GET', '/connections');
          if (list.text.includes(host)) p.push(`${label} lists the unshared operator row`);
          const got = await call(who, 'GET', `/connections/${id}`);
          if (got.status !== 404) p.push(`${label} reads the unshared row: ${short(got)}`);
          const oauth = await start(who, id, label === 'A' ? fx.A.slug : fx.B.slug);
          if (oauth.status !== 404) p.push(`${label} starts OAuth with it: ${short(oauth)}`);
        }
        // Org admins may not mark anything shared.
        const ownShared = await call(fx.A.users.admin, 'POST', '/connections', {
          orgUrl: 'https://ago-a-shared.example.test',
          clientId: 'client-a',
          shared: true,
        });
        if (ownShared.status !== 403) p.push(`A creates a shared row: ${short(ownShared)}`);

        // Shared by the operator: usable by org admins, still not theirs to change.
        const shared = await call(fx.OP.users.admin, 'PATCH', `/connections/${id}`, {
          shared: true,
        });
        if (shared.status !== 200) p.push(`operator shares the row: ${short(shared)}`);
        const aList = await call(fx.A.users.admin, 'GET', '/connections');
        if (!aList.text.includes(host)) p.push(`A does not list the shared row: ${short(aList)}`);
        if (aList.text.includes(`ago-${fx.B.slug}`)) p.push("A's list holds B's connection");
        const flags = async (who: { token: string }) => {
          const r = await call(who, 'GET', `/connections/${id}`);
          return r.body as { canEdit?: boolean; canShare?: boolean; createdById?: string | null };
        };
        const opView = await flags(fx.OP.users.admin);
        if (opView.canEdit !== true || opView.canShare !== true)
          p.push(`operator's view of its own row: ${JSON.stringify(opView)}`);
        if (typeof opView.createdById !== 'string')
          p.push(`operator's view of its own row lost createdById: ${JSON.stringify(opView)}`);
        const aView = await flags(fx.A.users.admin);
        if (aView.canEdit !== false || aView.canShare !== false)
          p.push(`A's view of the shared row: ${JSON.stringify(aView)}`);
        // The row names an operator user; an org that cannot edit it must not see that id.
        if (aView.createdById !== null)
          p.push(`A's view of the shared row names its creator: ${JSON.stringify(aView)}`);
        if (aList.text.includes(fx.OP.users.admin.id))
          p.push("A's list names the operator user who made the shared row");
        const aOauth = await start(fx.A.users.admin, id, fx.A.slug);
        if (aOauth.status !== 201 && aOauth.status !== 200)
          p.push(`A starts OAuth with the shared row: ${short(aOauth)}`);
        const aPatch = await call(fx.A.users.admin, 'PATCH', `/connections/${id}`, {
          displayName: 'taken',
        });
        if (aPatch.status !== 403) p.push(`A edits the operator's row: ${short(aPatch)}`);
        const aDelete = await call(fx.A.users.admin, 'DELETE', `/connections/${id}`);
        if (aDelete.status !== 403) p.push(`A deletes the operator's row: ${short(aDelete)}`);

        // The same portal host is allowed once per org, and only once.
        const aHost = `ago-${fx.A.slug}.example.test`;
        const bSame = await call(fx.B.users.admin, 'POST', '/connections', {
          orgUrl: `https://${aHost}`,
          clientId: 'client-b',
        });
        if (bSame.status !== 201) p.push(`B registers the same host as A: ${short(bSame)}`);
        const bTwice = await call(fx.B.users.admin, 'POST', '/connections', {
          orgUrl: `https://${aHost}`,
          clientId: 'client-b',
        });
        if (bTwice.status !== 400) p.push(`B registers it twice: ${short(bTwice)}`);
        const bCreated = (bSame.body as { id?: string } | undefined)?.id;
        if (bCreated) {
          const aGot = await call(fx.A.users.admin, 'GET', `/connections/${bCreated}`);
          if (aGot.status !== 404) p.push(`A reads B's new row: ${short(aGot)}`);
          await call(fx.B.users.admin, 'DELETE', `/connections/${bCreated}`);
        }
      } finally {
        await call(fx.OP.users.admin, 'DELETE', `/connections/${id}`);
      }
      return verdict(p);
    },
  },
  {
    // The lock hides a boundary that is private to the layer's org from
    // a reader in another org. The public tier clip reads it as system
    // work; if it were read as the caller, the clip would close and a
    // public layer would show no features to everyone outside its org.
    name: "a public layer clipped to its org's private boundary still serves its features",
    modes: BOTH,
    async run(state) {
      const { app, fx, hosts } = state;
      const p: string[] = [];
      const layer = fx.A.items['data_layer:public'];
      if (!layer) return verdict(['seed has no public data layer for org A']);
      // A boundary around the public rows of org A (see AREAS in the seed).
      const around = await createItem(state, fx.A.users.admin, {
        type: 'geo_boundary',
        title: 'A private tier boundary',
        access: 'private',
        data: { geometry: square([-116.95, 34.05], 1) },
      });
      if (!around.id) return verdict([`could not create the boundary: ${short(around.res)}`]);
      const set = await api(app.baseUrl, fx.A.users.admin, 'PATCH', `/api/items/${layer}`, {
        publicGeoBoundaryId: around.id,
      });
      if (set.status !== 200) return verdict([`could not set the tier boundary: ${short(set)}`]);
      try {
        const path = `/api/public/items/${layer}/layers/${LAYER_ID}/geojson?org=${fx.A.slug}`;
        const readers: Array<[string, { token: string } | null]> = [
          ['signed out', null],
          ...(hosts ? [] : ([["B's admin", fx.B.users.admin]] as Array<[string, { token: string }]>)),
          ["A's admin", fx.A.users.admin],
        ];
        for (const [label, who] of readers) {
          const n = featureCount(await api(app.baseUrl, who, 'GET', path));
          if (n !== 2) p.push(`${label}: public layer behind a private tier boundary shows ${n} features, expected 2`);
        }
      } finally {
        await api(app.baseUrl, fx.A.users.admin, 'PATCH', `/api/items/${layer}`, {
          publicGeoBoundaryId: null,
        });
      }
      return verdict(p);
    },
  },
  {
    // A layer may only be clipped by a boundary of its own org or a
    // public one. Otherwise an admin could point a public layer at
    // another org's private boundary and read its shape off which
    // features show.
    name: "a layer cannot be clipped by another org's private boundary, at save or at read",
    modes: BOTH,
    async run(state) {
      const { app, fx, pool, hosts } = state;
      const p: string[] = [];
      const layer = fx.B.items['data_layer:public'];
      if (!layer) return verdict(['seed has no public data layer for org B']);
      // Covers B's public rows (see AREAS in the seed), so a clip that
      // applied would keep 2 features and a closed one shows none.
      const aPrivate = await createItem(state, fx.A.users.admin, {
        type: 'geo_boundary',
        title: "A's private boundary",
        access: 'private',
        data: { geometry: square([-116.45, 34.05], 1) },
      });
      if (!aPrivate.id) return verdict([`could not create the boundary: ${short(aPrivate.res)}`]);
      // At save: B's admin may not point the layer at it.
      const save = await api(app.baseUrl, fx.B.users.admin, 'PATCH', `/api/items/${layer}`, {
        publicGeoBoundaryId: aPrivate.id,
      });
      if (save.status < 400 || save.status >= 500) {
        p.push(`B pointed its layer at A's private boundary: expected a 4xx, got ${short(save)}`);
      }
      // At share: the same rule for a share's boundary.
      const share = await api(app.baseUrl, fx.B.users.admin, 'POST', `/api/items/${layer}/share`, {
        principalType: 'user',
        principalId: fx.B.users.viewer.id,
        permission: 'view',
        geoBoundaryId: aPrivate.id,
      });
      if (share.status >= 200 && share.status < 300) {
        p.push(`B shared its layer with A's private boundary as the clip: ${short(share)}`);
      }
      // At read: a stored reference that got there some other way
      // closes the clip rather than applying it.
      await pool.query('UPDATE item SET public_geo_boundary_id = $1 WHERE id = $2', [aPrivate.id, layer]);
      try {
        const path = `/api/public/items/${layer}/layers/${LAYER_ID}/geojson?org=${fx.B.slug}`;
        const readers: Array<[string, { token: string } | null]> = [
          ['signed out', null],
          ...(hosts ? [] : ([["A's admin", fx.A.users.admin]] as Array<[string, { token: string }]>)),
        ];
        for (const [label, who] of readers) {
          const n = featureCount(await api(app.baseUrl, who, 'GET', path));
          if (n !== 0) p.push(`${label}: another org's private boundary was applied or ignored (${n} features)`);
        }
      } finally {
        await pool.query('UPDATE item SET public_geo_boundary_id = NULL WHERE id = $1', [layer]);
      }
      return verdict(p);
    },
  },
  {
    name: 'a boundary clip from another org applies only when it is public',
    modes: BOTH,
    async run(state) {
      const { app, fx } = state;
      const p: string[] = [];
      // Boundaries of A around nothing B has: if one is applied to B's
      // layer, B's features disappear.
      const far = square([0, 0], 1);
      const privateB = await createItem(state, fx.A.users.admin, {
        type: 'geo_boundary',
        title: 'A private boundary',
        access: 'private',
        data: { geometry: far },
      });
      const publicB = await createItem(state, fx.A.users.admin, {
        type: 'geo_boundary',
        title: 'A public boundary',
        access: 'public',
        data: { geometry: far },
      });
      if (!privateB.id || !publicB.id)
        return verdict([`could not create boundaries: ${short(privateB.res)}`]);
      const layer = fx.B.items['data_layer:private']!;
      // The v3 feature route. The item GeoJSON route applies the same
      // helper to per-item tables, which a v3 layer does not have.
      for (const path of [`/api/items/${layer}/layers/${LAYER_ID}/geojson`]) {
        const plain = featureCount(await api(app.baseUrl, fx.B.users.admin, 'GET', path));
        const withPrivate = featureCount(
          await api(app.baseUrl, fx.B.users.admin, 'GET', `${path}?clip=${privateB.id}`),
        );
        const withPublic = featureCount(
          await api(app.baseUrl, fx.B.users.admin, 'GET', `${path}?clip=${publicB.id}`),
        );
        if (plain !== 2) p.push(`${path}: B's own layer has ${plain} features, expected 2`);
        if (withPrivate !== plain)
          p.push(`${path}: A's private boundary changed B's result (${withPrivate})`);
        if (withPublic !== 0) p.push(`${path}: A's public boundary did not apply (${withPublic})`);
      }
      return verdict(p);
    },
  },
  {
    name: "a map extent never uses another org's private layer",
    modes: BOTH,
    async run(state) {
      const { app, fx } = state;
      const p: string[] = [];
      const own = fx.B.items['data_layer:private']!;
      const { id } = await createItem(state, fx.B.users.admin, {
        type: 'map',
        title: 'B map with own layer',
        access: 'private',
        data: mapData(own),
      });
      if (!id) return verdict(['B could not create its own map']);
      // Point the map at A's private layer as well and let the refresh run.
      const r = await api(app.baseUrl, fx.B.users.admin, 'PATCH', `/api/items/${id}`, {
        data: {
          layers: [
            ...(mapData(own).layers as unknown[]),
            mapLayer('l2', fx.A.items['data_layer:private']!),
          ],
        },
      });
      if (r.status === 200) {
        await sleep(1500);
        const bbox = await bboxOf(state, fx.B.users.admin, id);
        if (covers(bbox, AREAS.A.private))
          p.push(`B's map extent covers A's private layer: ${bbox.join(',')}`);
        await api(
          app.baseUrl,
          fx.B.users.admin,
          'POST',
          '/api/admin/housekeeping/recompute-extents',
        );
        const after = await bboxOf(state, fx.B.users.admin, id);
        if (covers(after, AREAS.A.private))
          p.push(`after recompute, B's map covers A's private layer: ${after.join(',')}`);
        for (const path of [
          `/api/items/${id}`,
          `/api/items/${id}/web-map.json`,
          `/api/items/${id}/dependencies`,
        ]) {
          const res = await api(app.baseUrl, fx.B.users.admin, 'GET', path);
          const leaks = fx.A.secrets.filter(
            (s) => res.text.includes(s) && s !== fx.A.items['data_layer:private'],
          );
          if (leaks.length) p.push(`${path} shows A's data: ${leaks.join(', ')}`);
        }
      }
      return verdict(p);
    },
  },
  {
    name: 'map save refuses a layer the author cannot read',
    modes: BOTH,
    async run(state) {
      const { fx } = state;
      const { res } = await createItem(state, fx.B.users.admin, {
        type: 'map',
        title: 'B map with A layer',
        access: 'private',
        data: mapData(fx.A.items['data_layer:private']!),
      });
      return verdict(
        res.status < 300 ? [`saved with another org's private layer id: ${res.status}`] : [],
      );
    },
  },
  {
    name: 'map save keeps a layer the author lost access to, and refuses adding one',
    modes: BOTH,
    async run(state) {
      const { app, fx } = state;
      const p: string[] = [];
      const admin = fx.B.users.admin;
      const author = fx.B.users.contributor;
      // A layer of B's admin, shared with the author while the map is made.
      const { id: layer } = await createItem(state, admin, {
        type: 'data_layer',
        title: 'B layer shared for a while',
        access: 'private',
        data: { version: 3, layers: [] },
      });
      if (!layer) return verdict(["B's admin could not create a layer"]);
      const share = { principalType: 'user', principalId: author.id, permission: 'view' };
      await api(app.baseUrl, admin, 'POST', `/api/items/${layer}/share`, share);
      const { res, id: map } = await createItem(state, author, {
        type: 'map',
        title: 'B author map',
        access: 'private',
        data: mapData(layer),
      });
      if (!map)
        return verdict([`the author could not save a map with a shared layer: ${short(res)}`]);
      await api(app.baseUrl, admin, 'DELETE', `/api/items/${layer}/share`, share);
      const again = await api(app.baseUrl, author, 'PATCH', `/api/items/${map}`, {
        title: 'B author map, edited',
        data: { ...mapData(layer), zoom: 4 },
      });
      if (again.status !== 200) p.push(`saving the stored layer again: ${short(again)}`);
      const added = await api(app.baseUrl, author, 'PATCH', `/api/items/${map}`, {
        data: {
          layers: [
            ...(mapData(layer).layers as unknown[]),
            mapLayer('l2', fx.A.items['data_layer:org']!),
          ],
        },
      });
      if (added.status !== 400)
        p.push(`adding another org's layer: expected 400, got ${short(added)}`);
      const unknown = await api(app.baseUrl, author, 'PATCH', `/api/items/${map}`, {
        data: {
          layers: [
            ...(mapData(layer).layers as unknown[]),
            mapLayer('l2', '00000000-0000-4000-8000-00000000abcd'),
          ],
        },
      });
      // An id that does not exist gets the same answer.
      const body = (r: ApiResult): string => {
        const { requestId: _r, ...rest } = (r.body ?? {}) as Record<string, unknown>;
        void _r;
        return JSON.stringify(rest).replace(/[0-9a-f-]{36}/g, '<id>');
      };
      if (unknown.status !== added.status || body(unknown) !== body(added)) {
        p.push(`an unknown id answered differently: ${short(unknown)} / ${short(added)}`);
      }
      return verdict(p);
    },
  },
  {
    name: "map extent refresh and housekeeping recompute agree on another org's public layer",
    modes: BOTH,
    async run(state) {
      const { app, fx } = state;
      const { id } = await createItem(state, fx.B.users.admin, {
        type: 'map',
        title: 'B map with A public layer',
        access: 'private',
        data: mapData(fx.B.items['data_layer:public']!),
      });
      if (!id) return verdict(['B could not save its map']);
      // A's own recompute stores its layers' extents first.
      await api(app.baseUrl, fx.A.users.admin, 'POST', '/api/admin/housekeeping/recompute-extents');
      // Saving the map's data runs the background extent refresh.
      const save = await api(app.baseUrl, fx.B.users.admin, 'PATCH', `/api/items/${id}`, {
        data: mapData(fx.A.items['data_layer:public']!),
      });
      if (save.status !== 200)
        return verdict([`B could not point its map at A's public layer: ${short(save)}`]);
      await sleep(1500);
      const refreshed = await bboxOf(state, fx.B.users.admin, id);
      if (!covers(refreshed, AREAS.A.public)) {
        return verdict([`the refresh did not use A's public layer: [${refreshed.join(',')}]`]);
      }
      await api(app.baseUrl, fx.B.users.admin, 'POST', '/api/admin/housekeeping/recompute-extents');
      const recomputed = (
        (
          (await api(app.baseUrl, fx.B.users.admin, 'GET', `/api/items/${id}`)).body as {
            bbox?: number[];
          }
        )?.bbox ?? []
      ).map(Number);
      return verdict(
        JSON.stringify(refreshed) === JSON.stringify(recomputed)
          ? []
          : [`refresh gave [${refreshed.join(',')}], recompute gave [${recomputed.join(',')}]`],
      );
    },
  },
  {
    name: 'a derived layer of another org reads as not found and cannot be used as a source',
    modes: BOTH,
    async run(state) {
      const { app, fx } = state;
      const p: string[] = [];
      for (const access of ['private', 'org'] as const) {
        const id = fx.A.items[`derived_layer:${access}`];
        if (!id) {
          p.push(`the ${access} derived layer fixture was not created`);
          continue;
        }
        for (const path of [
          `/api/items/${id}`,
          `/api/items/${id}/geojson`,
          `/api/items/${id}/dependencies`,
        ]) {
          const own = await api(app.baseUrl, fx.A.users.admin, 'GET', path);
          const other = await api(app.baseUrl, fx.B.users.admin, 'GET', path);
          if (own.status !== 200) p.push(`control ${path}: ${short(own)}`);
          if (other.status !== 404) p.push(`${path}: expected 404, got ${short(other)}`);
          const leaks = fx.A.secrets.filter((x) => other.text.includes(x) && x !== id);
          if (leaks.length) p.push(`${path} showed A's data: ${leaks.join(', ')}`);
        }
      }
      const source = fx.A.items['derived_layer:private'];
      if (source) {
        const { res } = await createItem(state, fx.B.users.admin, {
          type: 'derived_layer',
          title: "B layer from A's derived layer",
          access: 'private',
          data: {
            version: 1,
            source: { kind: 'derived_layer', itemId: source },
            pipeline: [{ tool: 'buffer', params: { mode: 'fixed', distance: 10, unit: 'meters' } }],
            featureLimit: 1000,
            outputSchema: [],
            bbox: [],
          },
        });
        if (res.status < 300) p.push(`B saved a derived layer on A's derived layer: ${res.status}`);
      }
      return verdict(p);
    },
  },
  {
    name: "expressions: layer names resolve inside the caller's org",
    modes: BOTH,
    async run(state) {
      const { app, fx } = state;
      const p: string[] = [];
      // A layer whose title only A uses, with A's marker in its rows.
      const { id } = await createItem(state, fx.A.users.admin, {
        type: 'data_layer',
        title: 'Only in A layer',
        access: 'private',
        data: {
          version: 3,
          layers: [
            {
              id: LAYER_ID,
              name: 'Sites',
              geometryType: 'point',
              fields: [{ name: 'note', type: 'string' }],
            },
          ],
        },
      });
      if (!id) return verdict(['A could not create its layer']);
      await api(
        app.baseUrl,
        fx.A.users.admin,
        'POST',
        `/api/items/${id}/layers/${LAYER_ID}/features`,
        {
          features: [
            {
              geometry: { type: 'Point', coordinates: [140, -35] },
              properties: { note: fx.A.secrets[0] },
            },
          ],
        },
      );
      const layer = fx.B.items['data_layer:private']!;
      const r = await api(
        app.baseUrl,
        fx.B.users.admin,
        'POST',
        `/api/items/${layer}/layers/${LAYER_ID}/expressions/evaluate`,
        {
          expressions: {
            sameTitle: "nearest(layer('Shared title data_layer private')).note",
            onlyA: "nearest(layer('Only in A layer')).note",
          },
        },
      );
      if (r.status !== 200 && r.status !== 201) p.push(`evaluate: ${short(r)}`);
      const leaks = fx.A.secrets.filter((x) => r.text.includes(x));
      if (leaks.length) p.push(`B's expression read A's rows: ${leaks.join(', ')}`);
      if (!r.text.includes(fx.B.secrets[0]!))
        p.push(`control: the same title did not find B's own layer: ${short(r)}`);
      return verdict(p);
    },
  },
  {
    name: "realtime: a ticket for one map cannot join another org's map room",
    modes: BOTH,
    async run(state) {
      const { app, fx } = state;
      const p: string[] = [];
      const mapA = fx.A.items['map:private']!;
      const mapB = fx.B.items['map:private']!;
      const ticketA = await ticketFor(state, fx.A.users.admin, mapA);
      const ticketB = await ticketFor(state, fx.B.users.admin, mapB);
      if (!ticketA || !ticketB) return verdict(['could not get tickets for own maps']);
      // Routed by address, the socket is opened at the address of the map's org.
      const at = state.hosts ? { 'x-forwarded-host': hostOf(fx.A.slug) } : {};
      if ((await joinRoom(app.baseUrl, mapA, ticketB, at)) !== 'closed')
        p.push("B joined A's room with its own ticket");
      if ((await joinRoom(app.baseUrl, mapA, 'not-a-ticket', at)) !== 'closed')
        p.push("a made-up ticket joined A's room");
      if ((await joinRoom(app.baseUrl, mapA, ticketA, at)) !== 'joined')
        p.push('control: A could not join its own room');
      return verdict(p);
    },
  },
];

/** A refusal body with request ids and item ids blanked, for comparing two answers. */
function answerShape(r: ApiResult): string {
  const { requestId: _r, ...rest } = (r.body ?? {}) as Record<string, unknown>;
  void _r;
  return `${r.status} ${JSON.stringify(rest).replace(/[0-9a-f-]{36}/g, '<id>')}`;
}

/** An id that names no item. */
const UNKNOWN_ID = '00000000-0000-4000-8000-00000000abcd';

/** Minimal v3 data layer data with the fixtures' sublayer. */
const LAYER_DATA = {
  version: 3,
  layers: [
    {
      id: LAYER_ID,
      name: 'Sites',
      geometryType: 'point',
      fields: [{ name: 'note', type: 'string', label: 'Note', nullable: true }],
    },
  ],
};

/**
 * One item type and one reference field: how to write data that
 * refers to `ref`. `permission` is the share the author needs on the
 * target to set the reference at all.
 */
type ReferenceCase = {
  label: string;
  type: string;
  data(ref: string): Record<string, unknown>;
  permission?: 'view' | 'edit';
};

const REFERENCE_CASES: ReferenceCase[] = [
  { label: 'map clip boundary', type: 'map', data: (ref) => ({ layers: [], clipBoundaryId: ref }) },
  { label: 'map basemap', type: 'map', data: (ref) => ({ layers: [], basemap: ref }) },
  {
    label: 'map extent boundary',
    type: 'map',
    data: (ref) => ({ layers: [], defaultExtentBoundaryId: ref }),
  },
  { label: 'map geocoder', type: 'map', data: (ref) => ({ layers: [], geocoderId: ref }) },
  {
    label: 'map terrain',
    type: 'map',
    data: (ref) => ({ layers: [], terrain: { itemId: ref, tileUrl: '', stack: [{ itemId: ref, tileUrl: '' }] } }),
  },
  {
    label: 'derived layer source',
    type: 'derived_layer',
    data: (ref) => ({
      version: 1,
      source: { kind: 'data_layer', itemId: ref, layerKey: LAYER_ID },
      pipeline: [{ tool: 'buffer', params: { mode: 'fixed', distance: 100, unit: 'meters' } }],
      featureLimit: 1000,
      outputSchema: [],
      bbox: [],
    }),
  },
  {
    label: 'editor app map',
    type: 'web_app',
    data: (ref) => ({ template: 'editor', mapId: ref, targets: [] }),
  },
  {
    label: 'custom app map widget',
    type: 'web_app',
    data: (ref) => ({
      template: 'custom',
      config: {
        custom: {
          pages: [{ id: 'p1', title: 'Page', widgets: [{ id: 'w1', config: { kind: 'map', mapId: ref } }] }],
        },
      },
    }),
  },
  { label: 'folder child', type: 'folder', data: (ref) => ({ childItemIds: [ref] }) },
  { label: 'data collection map', type: 'data_collection', data: (ref) => ({ mapId: ref }) },
  {
    label: 'report template source',
    type: 'report_template',
    data: (ref) => ({ body: 'Report', sources: [{ itemId: ref, layerKey: LAYER_ID }] }),
  },
  {
    label: 'tile layer elevation',
    type: 'tile_layer',
    data: (ref) => ({ preferredElevationItemId: ref }),
  },
  {
    label: 'point cloud elevation',
    type: 'point_cloud',
    data: (ref) => ({ preferredElevationItemId: ref }),
  },
  {
    label: 'network pipes layer',
    type: 'network',
    data: (ref) => ({ version: 1, kind: 'water', pipes: { itemId: ref, layerKey: LAYER_ID }, links: [], dismissed: [] }),
  },
  {
    label: 'geocoder source layer',
    type: 'geocoding_service',
    data: (ref) => ({ sourceLayerId: ref }),
  },
  {
    label: 'form linked layer',
    type: 'form',
    permission: 'edit',
    data: (ref) => ({ schemaVersion: 1, questions: [], linkedLayerId: ref, linkedLayerKey: LAYER_ID }),
  },
  {
    label: 'tool target',
    type: 'tool',
    data: (ref) => ({ action: { kind: 'open-item', targetItemId: ref } }),
  },
  { label: 'print template map', type: 'print_template', data: (ref) => ({ defaultMapId: ref }) },
  {
    label: 'basemap composed map',
    type: 'basemap',
    data: (ref) => ({ version: 1, kind: 'composed-map', mapItemId: ref }),
  },
  {
    label: 'data layer pick list',
    type: 'data_layer',
    data: (ref) => ({
      version: 3,
      layers: [
        {
          id: LAYER_ID,
          name: 'Sites',
          geometryType: 'point',
          fields: [
            {
              name: 'kind',
              type: 'string',
              label: 'Kind',
              nullable: true,
              domain: { type: 'coded-value-ref', pickListItemId: ref },
            },
          ],
        },
      ],
    }),
  },
];

/**
 * For each reference an item can store: org B's author keeps a stored
 * reference after losing access to its target, cannot add org A's
 * private item, and gets the same answer for it as for an id that
 * does not exist.
 */
function referenceTopics(): Topic[] {
  return REFERENCE_CASES.map((c) => ({
    name: `references: ${c.label} keeps a stored reference and refuses adding another org's item`,
    modes: BOTH,
    async run(state: SuiteState): Promise<Verdict> {
      const { app, fx } = state;
      const p: string[] = [];
      const admin = fx.B.users.admin;
      const author = fx.B.users.contributor;
      const { res: made, id: target } = await createItem(state, admin, {
        type: 'data_layer',
        title: `B target for ${c.label}`,
        access: 'private',
        data: LAYER_DATA,
      });
      if (!target) return verdict([`B's admin could not create the target: ${short(made)}`]);
      const share = { principalType: 'user', principalId: author.id, permission: c.permission ?? 'view' };
      await api(app.baseUrl, admin, 'POST', `/api/items/${target}/share`, share);
      const { res, id } = await createItem(state, author, {
        type: c.type,
        title: `B ${c.label}`,
        access: 'private',
        data: c.data(target),
      });
      if (!id) return verdict([`control: the author could not save a readable reference: ${short(res)}`]);
      await api(app.baseUrl, admin, 'DELETE', `/api/items/${target}/share`, share);
      const stored = await api(app.baseUrl, author, 'GET', `/api/items/${id}`);
      const again = await api(app.baseUrl, author, 'PATCH', `/api/items/${id}`, {
        title: `B ${c.label}, edited`,
        data: (stored.body as { data?: unknown } | undefined)?.data ?? c.data(target),
      });
      if (again.status !== 200) p.push(`saving the stored reference again: ${short(again)}`);
      const other = fx.A.items['data_layer:private']!;
      const added = await api(app.baseUrl, author, 'PATCH', `/api/items/${id}`, {
        data: c.data(other),
      });
      if (added.status !== 400) p.push(`adding another org's item: expected 400, got ${short(added)}`);
      const unknown = await api(app.baseUrl, author, 'PATCH', `/api/items/${id}`, {
        data: c.data(UNKNOWN_ID),
      });
      if (answerShape(unknown) !== answerShape(added)) {
        p.push(`an unknown id answered differently: ${short(unknown)} / ${short(added)}`);
      }
      const leaks = fx.A.secrets.filter((x) => added.text.includes(x) && x !== other);
      if (leaks.length) p.push(`the refusal showed A's data: ${leaks.join(', ')}`);
      const created = await createItem(state, author, {
        type: c.type,
        title: `B ${c.label} with A's item`,
        access: 'private',
        data: c.data(other),
      });
      if (created.res.status !== 400)
        p.push(`creating with another org's item: expected 400, got ${short(created.res)}`);
      if (c.type === 'derived_layer') {
        // The author kept the recipe but can no longer read its source:
        // reads through it answer with nothing from the source.
        const fc = await api(app.baseUrl, author, 'GET', `/api/items/${id}/geojson`);
        if (fc.status === 200 && featureCount(fc) > 0)
          p.push(`the derived layer still served the unshared source: ${featureCount(fc)} features`);
        const row = await api(app.baseUrl, author, 'GET', `/api/items/${id}`);
        const bbox = (row.body as { bbox?: unknown[] } | undefined)?.bbox ?? [];
        if (bbox.length > 0) p.push(`the derived layer still showed the source extent: ${JSON.stringify(bbox)}`);
      }
      return verdict(p);
    },
  }));
}

/** Map "Save as" leaves out what the person saving cannot read and lists the ids. */
function mapSaveAsTopic(): Topic {
  return {
    name: "map save as leaves out another org's items and lists their ids",
    modes: BOTH,
    async run(state: SuiteState): Promise<Verdict> {
      const { app, fx } = state;
      const p: string[] = [];
      const author = fx.B.users.contributor;
      const source = fx.B.items['map:org'];
      const ownLayer = fx.B.items['data_layer:org'];
      const otherLayer = fx.A.items['data_layer:private']!;
      const otherBoundary = fx.A.items['geo_boundary:private'] ?? fx.A.items['map:private']!;
      if (!source || !ownLayer) return verdict(["B's org map or layer fixture was not created"]);
      const r = await api(app.baseUrl, author, 'POST', `/api/items/${source}/copy`, {
        title: 'B copy',
        includeMarkup: false,
        data: {
          layers: [mapLayer('mine', ownLayer), mapLayer('theirs', otherLayer)],
          clipBoundaryId: otherBoundary,
        },
      });
      if (r.status !== 201 && r.status !== 200) return verdict([`save as was refused: ${short(r)}`]);
      const body = r.body as { id?: string; omittedItemIds?: string[]; warnings?: string[] };
      const omitted = [...(body.omittedItemIds ?? [])].sort();
      const expected = [otherLayer, otherBoundary].sort();
      if (JSON.stringify(omitted) !== JSON.stringify(expected))
        p.push(`omittedItemIds: expected ${expected.join(', ')}, got ${omitted.join(', ')}`);
      if ((body.warnings ?? []).length !== expected.length)
        p.push(`expected one warning per left-out id, got ${JSON.stringify(body.warnings)}`);
      const leaks = fx.A.secrets.filter((x) => r.text.includes(x) && !expected.includes(x));
      if (leaks.length) p.push(`the answer showed A's data: ${leaks.join(', ')}`);
      if (body.id) {
        const copy = await api(app.baseUrl, author, 'GET', `/api/items/${body.id}`);
        const data = (copy.body as { data?: { layers?: Array<{ id: string }> } } | undefined)?.data;
        const text = JSON.stringify(data ?? {});
        for (const id of expected) if (text.includes(id)) p.push(`the copy still refers to ${id}`);
        if (!data?.layers?.some((l) => l.id === 'mine')) p.push('the readable layer was not kept');
      }
      return verdict(p);
    },
  };
}

TOPICS.push(
  ...referenceTopics(),
  mapSaveAsTopic(),
  elevationHintTopic(),
  appTemplateTopic(),
  ...ownOrgListTopics(),
);

/**
 * A map layer's elevation hint is copied from its tile item, not chosen
 * by the author: a hint naming another org's private item is left out
 * of the saved layer instead of refusing the save.
 */
function elevationHintTopic(): Topic {
  return {
    name: "map layer elevation hint naming another org's item is left out, not refused",
    modes: BOTH,
    async run(state: SuiteState): Promise<Verdict> {
      const { app, fx } = state;
      const p: string[] = [];
      const author = fx.B.users.contributor;
      const hidden = fx.A.items['data_layer:private']!;
      const { res: made, id: tile } = await createItem(state, author, {
        type: 'tile_layer',
        title: 'B tile for the hint',
        access: 'private',
        data: {},
      });
      if (!tile) return verdict([`control: the author could not create a tile layer: ${short(made)}`]);
      const layer = (id: string) => ({
        id,
        name: 'Tiles',
        visible: true,
        source: { kind: 'tile', itemId: tile, tileUrl: '', preferredElevationItemId: hidden },
      });
      const hintOf = async (mapId: string): Promise<unknown[]> => {
        const r = await api(app.baseUrl, author, 'GET', `/api/items/${mapId}`);
        const layers = (r.body as { data?: { layers?: Array<{ source?: Record<string, unknown> }> } })
          ?.data?.layers;
        return (layers ?? []).map((l) => l.source?.preferredElevationItemId);
      };
      const { res, id: map } = await createItem(state, author, {
        type: 'map',
        title: 'B map with a tile layer',
        access: 'private',
        data: { layers: [layer('t1')] },
      });
      if (!map) return verdict([`creating the map was refused: ${short(res)}`]);
      if (res.text.includes(hidden)) p.push('the create answer kept the hint');
      if ((await hintOf(map)).some((h) => h !== undefined)) p.push('the saved layer kept the hint');
      const added = await api(app.baseUrl, author, 'PATCH', `/api/items/${map}`, {
        data: { layers: [layer('t1'), layer('t2')] },
      });
      if (added.status !== 200) p.push(`adding a second tile layer was refused: ${short(added)}`);
      if ((await hintOf(map)).some((h) => h !== undefined)) p.push('the updated layers kept the hint');
      return verdict(p);
    },
  };
}

/**
 * Creating an app from a saved template the person can read leaves out
 * the template's references they cannot read and lists the ids. The
 * same payload without the template id, or with an unreadable id that
 * is not in the template, is refused as on any create.
 */
function appTemplateTopic(): Topic {
  return {
    name: 'an app made from a saved template leaves out what the person cannot read',
    modes: BOTH,
    async run(state: SuiteState): Promise<Verdict> {
      const { app, fx } = state;
      const p: string[] = [];
      const admin = fx.B.users.admin;
      const author = fx.B.users.contributor;
      const { id: privateMap } = await createItem(state, admin, {
        type: 'map',
        title: "B admin's private map",
        access: 'private',
        data: { layers: [] },
      });
      const ownLayer = fx.B.items['data_layer:org'];
      if (!privateMap || !ownLayer) return verdict(['fixtures for the template were not created']);
      const blueprint = (mapId: string) => ({
        version: 5,
        mapId,
        pages: [{ id: 'p1', title: 'Page', widgets: [{ id: 'w1', config: { kind: 'map', mapId } }] }],
        targets: [{ dataLayerId: ownLayer, layerKey: LAYER_ID }],
      });
      const { res: tres, id: template } = await createItem(state, admin, {
        type: 'app_template',
        title: 'B template',
        access: 'org',
        data: blueprint(privateMap),
      });
      if (!template) return verdict([`B's admin could not save the template: ${short(tres)}`]);
      const appData = (mapId: string) => ({
        version: 1,
        template: 'custom',
        config: { template: 'custom', custom: blueprint(mapId) },
      });
      const made = await createItem(state, author, {
        type: 'web_app',
        title: 'B app from template',
        access: 'private',
        data: appData(privateMap),
        fromTemplateId: template,
      });
      const body = made.res.body as { omittedItemIds?: string[]; warnings?: string[] };
      if (!made.id) p.push(`creating from the template was refused: ${short(made.res)}`);
      else {
        if (JSON.stringify(body.omittedItemIds) !== JSON.stringify([privateMap]))
          p.push(`omittedItemIds: ${JSON.stringify(body.omittedItemIds)}`);
        if ((body.warnings ?? []).length !== 1) p.push(`warnings: ${JSON.stringify(body.warnings)}`);
        const saved = await api(app.baseUrl, author, 'GET', `/api/items/${made.id}`);
        const text = JSON.stringify((saved.body as { data?: unknown }).data ?? {});
        if (text.includes(privateMap)) p.push('the app still refers to the unreadable map');
        if (!text.includes(ownLayer)) p.push('the readable layer target was not kept');
      }
      const plain = await createItem(state, author, {
        type: 'web_app',
        title: 'B app without the template id',
        access: 'private',
        data: appData(privateMap),
      });
      if (plain.res.status !== 400)
        p.push(`without fromTemplateId: expected 400, got ${short(plain.res)}`);
      const other = fx.A.items['data_layer:private']!;
      const extra = await createItem(state, author, {
        type: 'web_app',
        title: 'B app with an id not in the template',
        access: 'private',
        data: { ...appData(privateMap), extra: { mapId: other } },
        fromTemplateId: template,
      });
      const unknown = await createItem(state, author, {
        type: 'web_app',
        title: 'B app with an unknown id',
        access: 'private',
        data: { ...appData(privateMap), extra: { mapId: UNKNOWN_ID } },
        fromTemplateId: template,
      });
      if (extra.res.status !== 400)
        p.push(`an unreadable id not in the template: expected 400, got ${short(extra.res)}`);
      if (answerShape(extra.res) !== answerShape(unknown.res))
        p.push(`an unknown id answered differently: ${short(unknown.res)} / ${short(extra.res)}`);
      const foreign = fx.A.items['app_template:org'] ?? fx.A.items['app_template:private'];
      if (foreign) {
        const r = await createItem(state, author, {
          type: 'web_app',
          title: "B app from A's template",
          access: 'private',
          data: appData(privateMap),
          fromTemplateId: foreign,
        });
        if (r.res.status !== 404) p.push(`another org's template: expected 404, got ${short(r.res)}`);
      }
      return verdict(p);
    },
  };
}

export function topicsFor(mode: TenancyMode): Array<[string, Topic]> {
  return [...TOPICS, ...STORAGE_TOPICS]
    .filter((t) => t.modes.includes(mode))
    .map((t) => [t.name, t]);
}

// ---------------------------------------------------------------- lists hold the org's own items

/** Signed-in lists, searches and counts B's admin can ask for. */
const SIGNED_IN_LISTS = [
  '/api/items',
  '/api/items?limit=1',
  '/api/items?q=Shared%20title',
  '/api/items?type=data_layer,map',
  '/api/items?bbox=-180,-90,180,90',
  '/api/ogc/collections',
  '/api/stac/collections',
  '/api/stac/search',
] as const;

/** Public lists and feeds, each named with `org`. */
const PUBLIC_FEEDS = [
  '/api/public/landing',
  '/api/public/catalog.json',
  '/api/public/items?type=basemap',
  '/api/public/csw?service=CSW&request=GetRecords&maxRecords=200',
  '/api/public/csw?service=CSW&request=GetCapabilities',
  '/api/public/ogc',
  '/api/public/ogc/collections',
  '/api/public/ogc/collections/catalog',
  '/api/public/ogc/collections/catalog/items?limit=1000',
  '/api/public/ogc/collections/catalog/items?bbox=-180,-90,180,90&limit=1000',
  '/api/public/ogc/records?limit=1000',
  '/api/public/ogc/records?q=Shared&limit=1000',
  '/api/public/ogc/styles',
  '/api/public/stac',
  '/api/public/stac/collections',
  '/api/public/stac/collections/rasters',
  '/api/public/stac/collections/rasters/items',
  '/api/public/stac/search',
] as const;

const orgQuery = (path: string, slug: string): string =>
  `${path}${path.includes('?') ? '&' : '?'}org=${encodeURIComponent(slug)}`;

const holds = (r: ApiResult, ids: string[]): string[] => ids.filter((id) => r.text.includes(id));

function totalCount(r: ApiResult): number {
  return Number(r.headers.get('x-total-count') ?? 'NaN');
}

function ownOrgListTopics(): Topic[] {
  return [
    {
      name: "org B's lists, counts, searches and feeds never hold org A's public items",
      modes: ['multi'],
      async run({ app, fx, hosts }) {
        const p: string[] = [];
        const { A, B } = fx;
        for (const path of SIGNED_IN_LISTS) {
          const r = await api(app.baseUrl, B.users.admin, 'GET', path);
          if (r.status !== 200) p.push(`${path}: expected 200, got ${short(r)}`);
          const seen = holds(r, A.publicIds);
          if (seen.length) p.push(`${path} holds A's public items: ${seen.join(', ')}`);
        }
        const post = await api(app.baseUrl, B.users.admin, 'POST', '/api/stac/search', {});
        if (holds(post, A.publicIds).length) p.push("POST /api/stac/search holds A's public items");
        // The count covers exactly the rows the list returns: no
        // number that counts another org's items.
        const all = await api(app.baseUrl, B.users.admin, 'GET', '/api/items?limit=1000');
        const rows = Array.isArray(all.body) ? (all.body as Array<{ orgId?: string }>) : [];
        if (totalCount(all) !== rows.length)
          p.push(`X-Total-Count ${totalCount(all)} but ${rows.length} rows`);
        const foreign = rows.filter((r) => r.orgId !== B.orgId);
        if (foreign.length) p.push(`B's item list holds ${foreign.length} items of another org`);
        if (!holds(all, B.publicIds).length) p.push("control: B's list misses B's own public items");
        // Public feeds named for B: none of A's items; B's own are there.
        for (const path of PUBLIC_FEEDS) {
          for (const [who, label] of [
            [null, 'anonymous'],
            [A.users.admin, 'A'],
          ] as const) {
            const r = await api(app.baseUrl, who, 'GET', orgQuery(path, B.slug));
            // Routed by address, A's own address does not serve B's feed.
            if (hosts && who !== null) {
              if (r.status !== 404) p.push(`${label} ${path} for B: expected 404, got ${short(r)}`);
              continue;
            }
            if (r.status !== 200) p.push(`${label} ${path} for B: expected 200, got ${short(r)}`);
            const seen = holds(r, [...A.publicIds, ...Object.values(A.items)]);
            if (seen.length) p.push(`${label} ${path} for B holds A's items: ${seen.join(', ')}`);
          }
          const none = await api(app.baseUrl, null, 'GET', path);
          // Routed by address, no ?org= means the org of the address (A here).
          if (hosts) {
            if (none.status !== 200 || holds(none, B.publicIds).length)
              p.push(`${path} at A's address: expected A's feed only, got ${short(none)}`);
          } else if (none.status !== 404)
            p.push(`${path} with no org: expected 404, got ${short(none)}`);
        }
        const search = await api(app.baseUrl, null, 'POST', orgQuery('/api/public/stac/search', B.slug), {});
        if (search.status !== 200) p.push(`POST stac search for B: expected 200, got ${short(search)}`);
        if (holds(search, A.publicIds).length) p.push("POST stac search for B holds A's public items");
        const noOrgSearch = await api(app.baseUrl, null, 'POST', '/api/public/stac/search', {});
        if (hosts) {
          if (noOrgSearch.status !== 200 || holds(noOrgSearch, B.publicIds).length)
            p.push(`POST stac search at A's address: expected A's items only, got ${short(noOrgSearch)}`);
        } else if (noOrgSearch.status !== 404)
          p.push(`POST stac search with no org: expected 404, got ${short(noOrgSearch)}`);
        // Feeds that list items do list the named org's own public items.
        const layerB = B.items['data_layer:public']!;
        for (const path of [
          '/api/public/catalog.json',
          '/api/public/csw?service=CSW&request=GetRecords&maxRecords=200',
          '/api/public/ogc/collections',
          '/api/public/ogc/collections/catalog/items?limit=1000',
          '/api/public/ogc/records?limit=1000',
          '/api/public/ogc/styles',
        ]) {
          const r = await api(app.baseUrl, null, 'GET', orgQuery(path, B.slug));
          if (!r.text.includes(layerB)) p.push(`control: ${path} for B misses B's public layer`);
        }
        // Links a client follows stay in the named org.
        const landing = await api(app.baseUrl, null, 'GET', orgQuery('/api/public/ogc', B.slug));
        const links = ((landing.body as { links?: Array<{ href: string; rel: string }> })?.links ?? [])
          .filter((l) => l.rel === 'data' || l.rel.endsWith('/records'));
        for (const l of links) {
          if (!l.href.includes(`org=${B.slug}`)) p.push(`OGC landing link ${l.href} drops the org`);
        }
        return verdict(p);
      },
    },
    {
      name: "org A's public item stays readable by direct link, signed in from B and signed out",
      modes: BOTH,
      async run({ app, fx }) {
        const p: string[] = [];
        const { A, B } = fx;
        const layer = A.items['data_layer:public']!;
        const map = A.items['map:public']!;
        const signedIn = [
          `/api/items/${layer}`,
          `/api/items/${map}`,
          `/api/items/${layer}/layers/${LAYER_ID}/features`,
          `/api/items/${layer}/geojson`,
        ];
        for (const path of signedIn) {
          const r = await api(app.baseUrl, B.users.admin, 'GET', path);
          if (r.status !== 200) p.push(`B ${path}: expected 200, got ${short(r)}`);
        }
        const signedOut = [
          `/api/public/items/${layer}`,
          `/api/public/items/${map}`,
          `/api/public/items/${layer}/layers/${LAYER_ID}/features`,
          `/api/public/items/${layer}/layers/${LAYER_ID}/tilejson.json`,
          `/api/public/items/${layer}/layers/${LAYER_ID}/tile/0/0/0.mvt`,
          `/api/public/ogc/collections/${layer}`,
          `/api/public/ogc/collections/${layer}/items`,
          `/api/public/ogc/records/${layer}`,
          `/api/public/ogc/collections/catalog/items/${layer}`,
          `/api/public/ogc/styles/${layer}`,
          `/api/public/ogc/aardvark/${layer}.json`,
        ];
        for (const path of signedOut) {
          for (const [who, label] of [
            [null, 'anonymous'],
            [B.users.admin, 'B'],
          ] as const) {
            const r = await api(app.baseUrl, who, 'GET', path);
            if (r.status < 200 || r.status >= 300) p.push(`${label} ${path}: expected 2xx, got ${short(r)}`);
          }
        }
        // The org and private twins stay hidden from B.
        for (const id of [A.items['data_layer:org']!, A.items['data_layer:private']!]) {
          const r = await api(app.baseUrl, B.users.admin, 'GET', `/api/items/${id}`);
          if (r.status !== 404) p.push(`B /api/items/<A non-public>: expected 404, got ${short(r)}`);
        }
        return verdict(p);
      },
    },
    {
      name: "a public map of org A that draws org B's public layer renders for a signed-out viewer",
      modes: BOTH,
      async run(state) {
        const p: string[] = [];
        const { A, B } = state.fx;
        const layerB = B.items['data_layer:public']!;
        const made = await createItem(state, A.users.admin, {
          type: 'map',
          title: "A's map over B's layer",
          access: 'public',
          data: mapData(layerB),
        });
        if (!made.id) return verdict([`A could not save the map: ${short(made.res)}`]);
        const map = await api(state.app.baseUrl, null, 'GET', `/api/public/items/${made.id}`);
        if (map.status !== 200) p.push(`signed-out map read: expected 200, got ${short(map)}`);
        if (!map.text.includes(layerB)) p.push("the signed-out map lost B's layer");
        for (const path of [
          `/api/public/items/${layerB}`,
          `/api/public/items/${layerB}/layers/${LAYER_ID}/features`,
          `/api/public/items/${layerB}/layers/${LAYER_ID}/tile/0/0/0.mvt`,
        ]) {
          const r = await api(state.app.baseUrl, null, 'GET', path);
          if (r.status < 200 || r.status >= 300) p.push(`signed out ${path}: got ${short(r)}`);
        }
        // The map is A's: it shows in A's feeds, never in B's.
        const feedA = await api(state.app.baseUrl, null, 'GET', `/api/public/catalog.json?org=${A.slug}`);
        const feedB = await api(state.app.baseUrl, null, 'GET', `/api/public/catalog.json?org=${B.slug}`);
        // The catalog feed lists open data layers only: a public map is
        // shared by link, never catalogued, in either org's feed. A's own
        // open data layer is there, and B's is not.
        if (feedA.text.includes(made.id)) p.push("A's catalog lists a public map that is not open data");
        if (feedB.text.includes(made.id)) p.push("B's catalog lists A's map");
        if (!feedA.text.includes(A.items['data_layer:public']!)) p.push("A's catalog misses A's open data layer");
        if (feedA.text.includes(B.items['data_layer:public']!)) p.push("A's catalog lists B's open data layer");
        await api(state.app.baseUrl, A.users.admin, 'DELETE', `/api/items/${made.id}`);
        return verdict(p);
      },
    },
    {
      name: "a signed-out What's Here on a public map of org A reads org B's public layer too",
      modes: BOTH,
      async run(state) {
        const multiCentral = state.mode === 'multi' && !state.hosts;
        const p: string[] = [];
        const { A, B } = state.fx;
        const layerA = A.items['data_layer:public']!;
        const layerB = B.items['data_layer:public']!;
        const made = await createItem(state, A.users.admin, {
          type: 'map',
          title: "A's What's Here map over B's layer",
          access: 'public',
          data: { layers: [mapLayer('l1', layerA), mapLayer('l2', layerB)] },
        });
        if (!made.id) return verdict([`A could not save the map: ${short(made.res)}`]);
        // One shape over the public features of both orgs.
        const shape = { type: 'Polygon', coordinates: (square([-116.75, 34], 0.8) as { coordinates: unknown }).coordinates };
        const reg = await api(state.app.baseUrl, null, 'POST', '/api/areas-of-interest', {
          geometry: shape,
          itemId: made.id,
        });
        const areaId = (reg.body as { id?: string } | undefined)?.id;
        if (reg.status < 200 || reg.status >= 300 || !areaId) {
          await api(state.app.baseUrl, A.users.admin, 'DELETE', `/api/items/${made.id}`);
          return verdict([`signed-out area register on A's map: expected 2xx, got ${short(reg)}`]);
        }
        const count = async (layer: string, area: string): Promise<{ status: number; n: number; text: string }> => {
          const r = await api(
            state.app.baseUrl,
            null,
            'GET',
            `/api/public/items/${layer}/layers/${LAYER_ID}/aggregate?agg=count&area=${area}`,
          );
          const groups = (r.body as { groups?: Array<{ values?: { count?: number } }> } | undefined)?.groups;
          return { status: r.status, n: Number(groups?.[0]?.values?.count ?? -1), text: short(r) };
        };
        // Control: A's own layer on A's map.
        const own = await count(layerA, areaId);
        if (own.status !== 200 || own.n < 1) p.push(`signed-out area over A's own layer: expected a count, got ${own.text}`);
        // The mix: the area was saved for A's map, the layer is B's.
        const mixed = await count(layerB, areaId);
        if (mixed.status !== 200 || mixed.n < 1) {
          p.push(`signed-out area over B's public layer on A's map: expected a count, got ${mixed.text}`);
        }
        // Registering again (what the client does after a 410) gives the same row.
        const again = await api(state.app.baseUrl, null, 'POST', '/api/areas-of-interest', {
          geometry: shape,
          itemId: made.id,
        });
        if ((again.body as { id?: string } | undefined)?.id !== areaId) {
          p.push('registering the same shape for the same map twice gave two ids');
        }
        // An area saved for A is not B's to read: B's admin gets it as expired.
        if (multiCentral) {
          const asB = await api(
            state.app.baseUrl,
            B.users.admin,
            'GET',
            `/api/items/${layerB}/layers/${LAYER_ID}/aggregate?agg=count&area=${areaId}`,
          );
          if (asB.status !== 410) p.push(`B's admin reading with A's area: expected 410, got ${short(asB)}`);
        }
        await api(state.app.baseUrl, A.users.admin, 'DELETE', `/api/items/${made.id}`);
        return verdict(p);
      },
    },
    {
      name: "a group cannot take a member from another org, so a group share never crosses orgs",
      modes: BOTH,
      async run({ app, fx, pool }) {
        const p: string[] = [];
        const { A, B } = fx;
        const r = await api(app.baseUrl, A.users.admin, 'POST', `/api/groups/${A.groupId}/members`, {
          userId: B.users.viewer.id,
        });
        if (r.status !== 404) p.push(`A adding B's user to A's group: expected 404, got ${short(r)}`);
        const rows = await pool.query(
          'SELECT 1 FROM group_member WHERE group_id = $1 AND user_id = $2',
          [A.groupId, B.users.viewer.id],
        );
        if (rows.rowCount) p.push("B's user became a member of A's group");
        // Control: A's own user can be added.
        const own = await api(app.baseUrl, A.users.admin, 'POST', `/api/groups/${A.groupId}/members`, {
          userId: A.users.viewer.id,
        });
        if (own.status < 200 || own.status >= 300) p.push(`control: A adding A's user got ${short(own)}`);
        // Put the fixture back as the seed left it.
        await api(
          app.baseUrl,
          A.users.admin,
          'DELETE',
          `/api/groups/${A.groupId}/members/${A.users.viewer.id}`,
        );
        return verdict(p);
      },
    },
    {
      name: "org B never sees org A's public group in hosted mode, by list or by link",
      modes: BOTH,
      async run({ app, fx, mode }) {
        const p: string[] = [];
        const { A, B } = fx;
        const made = await api(app.baseUrl, A.users.admin, 'POST', '/api/groups', {
          title: "A's public group",
          access: 'public',
        });
        const groupId = (made.body as { id?: string } | undefined)?.id;
        if (!groupId) return verdict([`A could not make a public group: ${short(made)}`]);
        try {
          // The group list is also the "share with a group" picker; the
          // web searches it in the page.
          const list = await api(app.baseUrl, B.users.admin, 'GET', '/api/groups');
          if (list.status !== 200) p.push(`B GET /api/groups: expected 200, got ${short(list)}`);
          const listed = list.text.includes(groupId);
          if (mode === 'multi' && listed) p.push("B's group list holds A's public group");
          if (mode === 'single' && !listed)
            p.push("single mode: B's group list no longer shows A's public group");
          if (!list.text.includes(B.groupId)) p.push("control: B's group list misses B's own group");
          const direct = await api(app.baseUrl, B.users.admin, 'GET', `/api/groups/${groupId}`);
          const wantDirect = mode === 'multi' ? 404 : 200;
          if (direct.status !== wantDirect)
            p.push(`B reading A's public group by id: expected ${wantDirect}, got ${short(direct)}`);
          const priv = await api(app.baseUrl, B.users.admin, 'GET', `/api/groups/${A.groupId}`);
          if (priv.status !== 404)
            p.push(`B reading A's non-public group by id: expected 404, got ${short(priv)}`);
        } finally {
          await api(app.baseUrl, A.users.admin, 'DELETE', `/api/groups/${groupId}`);
        }
        return verdict(p);
      },
    },
    {
      name: "the user access summary counts public items of the user's own org only",
      modes: BOTH,
      async run({ app, fx, mode, pool }) {
        const p: string[] = [];
        const { A } = fx;
        const r = await api(
          app.baseUrl,
          A.users.admin,
          'GET',
          `/api/admin/users/${A.users.viewer.id}/access`,
        );
        if (r.status !== 200) return verdict([`access summary: expected 200, got ${short(r)}`]);
        const got = (r.body as { publicAccessibleCount?: number }).publicAccessibleCount;
        const count = async (sql: string, args: unknown[]): Promise<number> =>
          Number((await pool.query<{ n: string }>(sql, args)).rows[0]?.n ?? NaN);
        const own = await count(
          "SELECT count(*) AS n FROM item WHERE org_id = $1 AND access = 'public' AND deleted_at IS NULL",
          [A.orgId],
        );
        const all = await count(
          "SELECT count(*) AS n FROM item WHERE access = 'public' AND deleted_at IS NULL",
          [],
        );
        if (!(all > own)) p.push(`fixture: expected public items in more than one org (${own}/${all})`);
        const expected = mode === 'multi' ? own : all;
        if (got !== expected)
          p.push(`publicAccessibleCount ${String(got)}, expected ${expected} (own ${own}, all ${all})`);
        return verdict(p);
      },
    },
    {
      name: 'a signed-in answer is private to shared caches, a signed-out one is left alone',
      modes: BOTH,
      async run({ app, fx, mode }) {
        const p: string[] = [];
        const signedIn = await api(app.baseUrl, fx.B.users.viewer, 'GET', '/api/portal-info');
        const signedOut = await api(app.baseUrl, null, 'GET', '/api/portal-info');
        if (signedIn.status !== 200) p.push(`signed-in portal-info: ${short(signedIn)}`);
        const cc = signedIn.headers.get('cache-control') ?? '';
        const vary = (signedIn.headers.get('vary') ?? '').toLowerCase();
        if (mode === 'multi') {
          if (!cc.includes('private')) p.push(`signed-in Cache-Control is "${cc}", expected private`);
          if (!vary.includes('authorization')) p.push(`signed-in Vary is "${vary}", expected Authorization`);
        } else if (cc !== '') {
          p.push(`single mode: signed-in portal-info gained Cache-Control "${cc}"`);
        }
        const outCc = signedOut.headers.get('cache-control') ?? '';
        if (outCc.includes('private')) p.push(`signed-out portal-info became private ("${outCc}")`);
        return verdict(p);
      },
    },
    {
      name: 'a person at a route limit does not stop another organization behind the same address',
      modes: BOTH,
      async run({ app, fx, mode }) {
        const p: string[] = [];
        const { A, B } = fx;
        // POST /api/ai/build allows 8 a minute and is not probed by the
        // route table, so spending its budget here touches no other check.
        // The empty body fails validation after the limit is counted.
        const path = '/api/ai/build';
        for (let i = 0; i < 8; i++) {
          const r = await api(app.baseUrl, A.users.admin, 'POST', path, {});
          if (r.status === 429) {
            p.push(`A was limited after ${i} calls`);
            return verdict(p);
          }
        }
        const over = await api(app.baseUrl, A.users.admin, 'POST', path, {});
        if (over.status !== 429) p.push(`A's ninth call: expected 429, got ${short(over)}`);
        const other = await api(app.baseUrl, B.users.admin, 'POST', path, {});
        const sameOrg = await api(app.baseUrl, A.users.viewer, 'POST', path, {});
        if (mode === 'multi') {
          if (other.status === 429) p.push("B was limited by A's calls");
          if (sameOrg.status === 429) p.push("A's viewer was limited by A's admin's calls");
        } else if (other.status !== 429) {
          // One organization: one address shares one budget, as before.
          p.push(`single mode: B behind the same address expected 429, got ${short(other)}`);
        }
        return verdict(p);
      },
    },
    {
      name: 'a search by area and a records bbox list hold only what the caller may list',
      modes: BOTH,
      async run({ app, fx, mode, pool }) {
        const p: string[] = [];
        const { A, B } = fx;
        const aPrivate = A.items['data_layer:private']!;
        const aPublic = A.items['data_layer:public']!;
        const bPrivate = B.items['data_layer:private']!;
        const bPublic = B.items['data_layer:public']!;
        const ids = [aPrivate, aPublic, bPrivate, bPublic];
        const saved = await pool.query<{ id: string; bbox: number[] }>(
          'SELECT id, bbox FROM item WHERE id = ANY($1::uuid[])',
          [ids],
        );
        await pool.query("UPDATE item SET bbox = '{1,1,2,2}' WHERE id = ANY($1::uuid[])", [ids]);
        try {
          const area = '0,0,3,3';
          const list = await api(app.baseUrl, B.users.admin, 'GET', `/api/items?limit=1000&bbox=${area}`);
          if (list.status !== 200) p.push(`B area search: ${short(list)}`);
          if (!list.text.includes(bPrivate)) p.push("control: B's area search misses B's own layer");
          if (list.text.includes(aPrivate)) p.push("B's area search holds A's private layer");
          const aPublicListed = list.text.includes(aPublic);
          if (mode === 'multi' && aPublicListed) p.push("B's area search holds A's public layer");
          if (mode === 'single' && !aPublicListed)
            p.push("single mode: B's area search no longer shows A's public layer");
          const records = await api(
            app.baseUrl,
            null,
            'GET',
            `/api/public/ogc/records?org=${B.slug}&limit=1000&bbox=${area}`,
          );
          if (records.status !== 200) p.push(`records for B: ${short(records)}`);
          if (!records.text.includes(bPublic)) p.push("control: B's records miss B's public layer");
          if (records.text.includes(aPublic)) p.push("B's records hold A's public layer");
        } finally {
          for (const r of saved.rows) {
            await pool.query('UPDATE item SET bbox = $2 WHERE id = $1', [r.id, r.bbox]);
          }
        }
        return verdict(p);
      },
    },
    {
      name: 'single mode lists and feeds keep showing every public item',
      modes: ['single'],
      async run({ app, fx }) {
        const p: string[] = [];
        const { A, B } = fx;
        const layerA = A.items['data_layer:public']!;
        const layerB = B.items['data_layer:public']!;
        const list = await api(app.baseUrl, B.users.admin, 'GET', '/api/items?limit=1000');
        if (!list.text.includes(layerA)) p.push("B's item list no longer shows A's public layer");
        for (const path of [
          '/api/public/ogc/records?limit=1000',
          '/api/public/ogc/collections',
          '/api/public/csw?service=CSW&request=GetRecords&maxRecords=200',
        ]) {
          const r = await api(app.baseUrl, null, 'GET', path);
          if (r.status !== 200) p.push(`${path}: expected 200, got ${short(r)}`);
          if (!r.text.includes(layerA) || !r.text.includes(layerB))
            p.push(`${path} with no org no longer lists every public layer`);
        }
        return verdict(p);
      },
    },
  ];
}
