// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Two organizations, A and B, with the same shape of content, for the
// isolation suites. Users and job rows are written with SQL; content
// is created through the API itself, as each org's own users, so it
// has the shape the product gives it.
//
// Both orgs use the same item titles on purpose: name lookups must
// find the caller's own item, never the other org's.

import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';

import { ITEM_TYPES } from '@gratis-gis/shared-types';

import { signTestToken, testFetch } from './harness.js';

export type OrgKey = 'A' | 'B' | 'OP';
export type Role = 'admin' | 'contributor' | 'viewer';
export type Access = 'private' | 'org' | 'public';

export type FixtureUser = {
  id: string;
  username: string;
  email: string;
  role: Role;
  orgKey: OrgKey;
  token: string;
};

export type OrgFixture = {
  key: OrgKey;
  orgId: string;
  slug: string;
  users: Record<Role, FixtureUser>;
  groupId: string;
  /** `${type}:${access}` to item id, for every item the API created. */
  items: Record<string, string>;
  /** Item types the API refused to create from the minimal payload. */
  skippedTypes: string[];
  layerId: string;
  /** Features of the private data layer. */
  featureIds: string[];
  /** Features of the public data layer. */
  publicFeatureIds: string[];
  attachmentId: string | null;
  /** A file a move's clean-up removed, waiting in the 7-day trash. */
  trashFileId: string;
  /** The attachment's storage key, without the kind prefix. */
  attachmentKey: string;
  threadId: string | null;
  replyId: string | null;
  drawingId: string | null;
  snapshotId: string | null;
  apiKeyId: string | null;
  apiKeyToken: string | null;
  mapIconId: string | null;
  jobs: Record<string, string>;
  notificationId: string;
  /** Strings that must never reach a caller of the other org. */
  secrets: string[];
  /** Ids of this org's public items: other orgs may see these on public routes. */
  publicIds: string[];
};

export type Fixtures = { A: OrgFixture; B: OrgFixture; OP: OrgFixture; baseUrl: string };

/** Stable ids, so a failing run can be read against the database. */
const ORG_IDS: Record<OrgKey, string> = {
  A: '1a000000-0000-4000-8000-00000000000a',
  B: '1b000000-0000-4000-8000-00000000000b',
  OP: '1c000000-0000-4000-8000-00000000000c',
};
const ROLE_SUFFIX: Record<Role, string> = { admin: '1', contributor: '2', viewer: '3' };

export const LAYER_ID = 'sites';
export const PIPES_LAYER_ID = 'pipes';

/** A marker written into every private and org-only text of an org. */
export function marker(key: OrgKey): string {
  return `only-org-${key.toLowerCase()}-marker`;
}

export function userId(org: OrgKey, role: Role): string {
  return ORG_IDS[org].slice(0, -1) + ROLE_SUFFIX[role];
}

export function orgId(org: OrgKey): string {
  return ORG_IDS[org];
}

/**
 * When set, every request of `api()` names the address of an org, as
 * the proxy would: the org of the token it carries, or the org its
 * `?org=` names. Set by a suite that boots the app with a base domain.
 */
let hostBase: string | undefined;
/** The org whose address a signed-out call uses when it names no org. */
let defaultSlug: string | undefined;
const slugOfToken = new Map<string, string>();

export function setHostBase(base: string | undefined, anonymousSlug?: string): void {
  hostBase = base;
  defaultSlug = anonymousSlug;
  if (base === undefined) slugOfToken.clear();
}

/** The address of an org under the suite's base domain. */
export function hostOf(slug: string): string {
  if (hostBase === undefined) throw new Error('no base domain is set');
  return `${slug}.${hostBase}`;
}

export function tokenFor(u: Omit<FixtureUser, 'token'>, slug: string): string {
  const token = signTestTokenFor(u, slug);
  slugOfToken.set(token, slug);
  return token;
}

function signTestTokenFor(u: Omit<FixtureUser, 'token'>, slug: string): string {
  return signTestToken({
    sub: u.id,
    preferred_username: u.username,
    email: u.email,
    name: u.username,
    org: slug,
    org_role: u.role,
  });
}

export type ApiResult = { status: number; body: unknown; text: string; headers: Headers };

/** One request to the app as a fixture user (or signed out with null). */
export async function api(
  baseUrl: string,
  user: { token: string } | null,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (user) headers.authorization = `Bearer ${user.token}`;
  if (hostBase !== undefined && !('x-forwarded-host' in headers)) {
    const slug = (user && slugOfToken.get(user.token)) ?? orgNamedBy(path) ?? defaultSlug;
    if (slug) headers['x-forwarded-host'] = hostOf(slug);
  }
  let payload: string | undefined;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await testFetch(baseUrl + path, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
    redirect: 'manual',
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let parsed: unknown = undefined;
  if ((res.headers.get('content-type') ?? '').includes('json')) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

/** The org a path names with `?org=`, for a signed-out call. */
function orgNamedBy(path: string): string | undefined {
  const q = path.indexOf('?');
  if (q < 0) return undefined;
  return new URLSearchParams(path.slice(q + 1)).get('org') ?? undefined;
}

function must<T>(r: ApiResult, what: string): T {
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`seed: ${what} answered ${r.status}: ${r.text.slice(0, 300)}`);
  }
  return r.body as T;
}

/** A map layer that shows one sublayer of a v3 data layer. */
export function mapLayer(id: string, itemId: string): Record<string, unknown> {
  return {
    id,
    name: 'Sites',
    visible: true,
    source: { kind: 'data-layer', itemId, layerKey: LAYER_ID },
  };
}

/** Minimal item data per type. Types missing here get `{}`. */
function itemData(type: string, layerItemId: string | undefined): Record<string, unknown> {
  switch (type) {
    case 'data_layer':
      return {
        version: 3,
        layers: [
          {
            id: LAYER_ID,
            name: 'Sites',
            geometryType: 'point',
            fields: [
              { name: 'status', type: 'string', label: 'Status', nullable: true },
              { name: 'note', type: 'string', label: 'Note', nullable: true },
            ],
          },
        ],
      };
    case 'map':
      return layerItemId ? { layers: [mapLayer('l1', layerItemId)] } : {};
    case 'derived_layer':
      return layerItemId
        ? {
            version: 1,
            source: { kind: 'data_layer', itemId: layerItemId, layerKey: LAYER_ID },
            pipeline: [
              { tool: 'buffer', params: { mode: 'fixed', distance: 100, unit: 'meters' } },
            ],
            featureLimit: 1000,
            outputSchema: [],
            bbox: [],
          }
        : {};
    default:
      return {};
  }
}

async function seedOrg(pool: Pool, baseUrl: string, key: OrgKey): Promise<OrgFixture> {
  const id = ORG_IDS[key];
  const slug = `iso-${key.toLowerCase()}`;
  await pool.query(
    `INSERT INTO organization (id, slug, name, created_at) VALUES ($1, $2, $3, $4)`,
    [
      id,
      slug,
      `Isolation ${key}`,
      // A is the oldest: the install org in single mode.
      new Date(Date.UTC(2020, 0, key === 'A' ? 1 : key === 'B' ? 2 : 3)),
    ],
  );
  const users = {} as Record<Role, FixtureUser>;
  for (const role of ['admin', 'contributor', 'viewer'] as const) {
    const u = {
      id: userId(key, role),
      username: `iso-${key.toLowerCase()}-${role}`,
      email: `iso-${key.toLowerCase()}-${role}@example.test`,
      role,
      orgKey: key,
    };
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $4, $3, $5)`,
      [u.id, id, u.username, u.email, role],
    );
    users[role] = { ...u, token: tokenFor(u, slug) };
  }

  const fx: OrgFixture = {
    key,
    orgId: id,
    slug,
    users,
    groupId: '',
    items: {},
    skippedTypes: [],
    layerId: LAYER_ID,
    featureIds: [],
    publicFeatureIds: [],
    attachmentId: null,
    trashFileId: '',
    attachmentKey: '',
    threadId: null,
    replyId: null,
    drawingId: null,
    snapshotId: null,
    apiKeyId: null,
    apiKeyToken: null,
    mapIconId: null,
    jobs: {},
    notificationId: '',
    secrets: [marker(key)],
    publicIds: [],
  };
  if (key === 'OP') {
    // Warm the sign-in so the operator's own built-ins exist.
    must(await api(baseUrl, users.admin, 'GET', '/api/users/me'), 'operator me');
    return fx;
  }
  const admin = users.admin;
  for (const u of Object.values(users)) {
    must(await api(baseUrl, u, 'GET', '/api/users/me'), `${u.username} me`);
    // The admin owns the public items, whose owner is public by design.
    fx.secrets.push(u.email);
    if (u.role !== 'admin') fx.secrets.push(u.id, u.username);
  }

  const group = must<{ id: string }>(
    await api(baseUrl, admin, 'POST', '/api/groups', {
      title: 'Field crew',
      description: `crew ${marker(key)}`,
      access: 'org',
    }),
    'group',
  );
  fx.groupId = group.id;
  fx.secrets.push(group.id);
  must(
    await api(baseUrl, admin, 'POST', `/api/groups/${group.id}/members`, {
      userId: users.contributor.id,
    }),
    'group member',
  );

  // A public group too. Only a single-org install shows it to other orgs;
  // a hosted install hides it, which the group isolation topic checks.
  must(
    await api(baseUrl, admin, 'POST', '/api/groups', {
      title: 'Open crew',
      // No marker: a public group is public by design, in single mode
      // to every org of the install.
      description: 'open crew',
      access: 'public',
    }),
    'public group',
  );

  // One item of every type at each access level. The data layer goes
  // first so the map can point at it.
  const order = ['data_layer', ...ITEM_TYPES.filter((t) => t !== 'data_layer')];
  for (const type of order) {
    for (const access of ['private', 'org', 'public'] as const) {
      const r = await api(baseUrl, admin, 'POST', '/api/items', {
        type,
        title: `Shared title ${type} ${access}`,
        description: access === 'public' ? 'Public item' : `Description ${marker(key)}`,
        access,
        data: itemData(type, fx.items[`data_layer:${access}`]),
      });
      if (r.status >= 200 && r.status < 300) {
        const itemId = (r.body as { id: string }).id;
        fx.items[`${type}:${access}`] = itemId;
        if (access === 'public') fx.publicIds.push(itemId);
        else fx.secrets.push(itemId);
      } else if (!fx.skippedTypes.includes(type)) {
        fx.skippedTypes.push(type);
      }
    }
  }

  // The public layer is also published as open data, so the anonymous
  // download route has something to answer for (it 404s anything else).
  if (fx.items['data_layer:public']) {
    must(
      await api(baseUrl, admin, 'PATCH', `/api/items/${fx.items['data_layer:public']}`, {
        license: 'CC0-1.0',
        openData: true,
      }),
      'open data layer',
    );
  }

  // Features in the private and the public layer.
  for (const access of ['private', 'public'] as const) {
    const layer = fx.items[`data_layer:${access}`];
    if (!layer) throw new Error('seed: the data layer was not created');
    const created = must<unknown>(
      await api(baseUrl, admin, 'POST', `/api/items/${layer}/layers/${LAYER_ID}/features`, {
        features: [
          {
            geometry: { type: 'Point', coordinates: pointFor(key, access, 0) },
            properties: { status: 'open', note: access === 'public' ? 'public row' : marker(key) },
          },
          {
            geometry: { type: 'Point', coordinates: pointFor(key, access, 0.1) },
            properties: {
              status: 'closed',
              note: access === 'public' ? 'public row' : marker(key),
            },
          },
        ],
      }),
      `features ${access}`,
    );
    const ids = featureIdsOf(created);
    if (access === 'private') {
      fx.featureIds = ids;
      fx.secrets.push(...ids);
    } else {
      fx.publicFeatureIds = ids;
    }
  }

  // Two short pipes for the network item, so a trace has something to answer with and the own-org
  // control sees a real 200. They live in a data layer of their own: the Sites layer is points.
  const networkItem = fx.items['network:private'];
  if (networkItem) {
    const pipesLayer = must<{ id: string }>(
      await api(baseUrl, admin, 'POST', '/api/items', {
        type: 'data_layer',
        title: 'Shared title data_layer pipes',
        description: `Description ${marker(key)}`,
        access: 'private',
        data: {
          version: 3,
          layers: [{ id: PIPES_LAYER_ID, name: 'Pipes', geometryType: 'line', fields: [] }],
        },
      }),
      'pipes layer',
    );
    fx.items['data_layer:pipes'] = pipesLayer.id;
    fx.secrets.push(pipesLayer.id);
    const [px, py] = pipesOrigin(key);
    must<unknown>(
      await api(baseUrl, admin, 'POST', `/api/items/${pipesLayer.id}/layers/${PIPES_LAYER_ID}/features`, {
        features: [
          {
            geometry: { type: 'LineString', coordinates: [[px, py], [px + 0.0005, py]] },
            properties: {},
          },
          {
            geometry: { type: 'LineString', coordinates: [[px + 0.0005, py], [px + 0.001, py]] },
            properties: {},
          },
        ],
      }),
      'pipes',
    );
    must(
      await api(baseUrl, admin, 'PATCH', `/api/items/${networkItem}`, {
        data: {
          version: 1,
          kind: 'water',
          pipes: { itemId: pipesLayer.id, layerKey: PIPES_LAYER_ID },
          links: [],
          dismissed: [],
        },
      }),
      'network settings',
    );
  }

  const layer = fx.items['data_layer:private']!;
  const map = fx.items['map:private'];

  // Share the private layer with the group (view).
  must(
    await api(baseUrl, admin, 'POST', `/api/items/${layer}/share`, {
      principalType: 'group',
      principalId: fx.groupId,
      permission: 'view',
    }),
    'share',
  );

  // A comment thread with one reply on the private layer.
  const thread = await api(baseUrl, admin, 'POST', `/api/items/${layer}/comments`, {
    body: `Thread ${marker(key)}`,
    parentKind: 'layer',
    parentId: LAYER_ID,
  });
  if (thread.status < 300) {
    fx.threadId = idOf(thread.body, ['id', 'threadId', 'thread.id']);
    if (fx.threadId) {
      fx.secrets.push(fx.threadId);
      const reply = await api(
        baseUrl,
        admin,
        'POST',
        `/api/items/${layer}/comments/${fx.threadId}/replies`,
        {
          body: `Reply ${marker(key)}`,
        },
      );
      if (reply.status < 300) fx.replyId = idOf(reply.body, ['id', 'comment.id']);
    }
  }

  // A drawing on the private map.
  if (map) {
    const drawing = await api(baseUrl, admin, 'POST', `/api/items/${map}/drawings`, {
      title: `Drawing ${marker(key)}`,
      features: [],
    });
    if (drawing.status < 300) fx.drawingId = idOf(drawing.body, ['id', 'drawing.id']);
  }

  // A snapshot: saving the private layer's item data makes one.
  const current = must<{ data: unknown }>(
    await api(baseUrl, admin, 'GET', `/api/items/${layer}`),
    'read layer',
  );
  must(
    await api(baseUrl, admin, 'PATCH', `/api/items/${layer}`, {
      description: `Edited ${marker(key)}`,
      data: current.data,
    }),
    'edit',
  );
  const snaps = await api(baseUrl, admin, 'GET', `/api/items/${layer}/snapshots`);
  if (snaps.status === 200) fx.snapshotId = firstId(snaps.body);

  // A personal API key for the admin.
  const key1 = await api(baseUrl, admin, 'POST', '/api/users/me/api-keys', { name: `key ${key}` });
  if (key1.status < 300) {
    const b = key1.body as { id: string; token: string };
    fx.apiKeyId = b.id;
    fx.apiKeyToken = b.token;
    slugOfToken.set(b.token, fx.slug);
    fx.secrets.push(b.id);
  }

  // Job rows, one in each job table, and a notification.
  const ins = async (sql: string, params: unknown[]): Promise<string> =>
    (await pool.query<{ id: string }>(sql, params)).rows[0]!.id;
  fx.jobs.import = await ins(
    `INSERT INTO import_job (item_id, layer_id, staging_id, source_file_name, source_layer_name, mode, created_by, org_id, status)
     VALUES ($1, $2, 'stage-1', 'sites.geojson', 'sites', 'append', $3, $4, 'succeeded') RETURNING id`,
    [layer, LAYER_ID, admin.id, id],
  );
  fx.jobs.analysis = await ins(
    `INSERT INTO analysis_job (org_id, user_id, kind, source_item_id, state) VALUES ($1, $2, 'hillshade', $3, 'succeeded') RETURNING id`,
    [id, admin.id, layer],
  );
  fx.jobs.agoImport = await ins(
    `INSERT INTO ago_import_job (created_by, org_id, status, portal_url, request_payload)
     VALUES ($1, $2, 'succeeded', 'https://example.test', '{}'::jsonb) RETURNING id`,
    [admin.id, id],
  );
  fx.jobs.agoExport = await ins(
    `INSERT INTO ago_export_job (org_id, created_by, status, portal_url, target_key, target_username, consent)
     VALUES ($1, $2, 'planned', 'https://example.test/sharing/rest', $3, 'someone', '{"categories":["files"]}'::jsonb) RETURNING id`,
    [id, admin.id, `export-${fx.slug}.example.test|org`],
  );
  await pool.query(
    `INSERT INTO ago_export_map (org_id, target_key, kind, source_id, target_id, state, fingerprint)
     VALUES ($1, $2, 'file', $3, $4, 'done', 'fp')`,
    [id, `export-${fx.slug}.example.test|org`, `item-${fx.slug}`, `target-${fx.slug}`],
  );
  await pool.query(
    `INSERT INTO org_invite (org_id, email, org_role, token_hash, expires_at)
     VALUES ($1, $2, 'viewer', $3, now() + interval '14 days')`,
    [id, `invitee-${fx.slug}@example.test`, `hash-${fx.slug}-${randomUUID()}`],
  );
  await pool.query(
    `INSERT INTO org_custom_domain (org_id, hostname, state, verify_token)
     VALUES ($1, $2, 'active', $3)`,
    [id, `maps-${fx.slug}.example.org`, `tok-${fx.slug}-${randomUUID()}`],
  );
  await pool.query(
    `INSERT INTO custom_login_code (org_id, member_id, hostname, code_hash, state_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + interval '1 day')`,
    [id, admin.id, `maps-${fx.slug}.example.org`, `code-${fx.slug}-${randomUUID()}`, `state-${fx.slug}-${randomUUID()}`],
  );
  await pool.query(
    `INSERT INTO custom_session (org_id, member_id, hostname, token_hash, expires_at, absolute_expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 day', now() + interval '2 days')`,
    [id, admin.id, `maps-${fx.slug}.example.org`, `session-${fx.slug}-${randomUUID()}`],
  );
  // An AI assistant connection: a client, a grant, a parked request, a
  // code and an access token, all of this org at its own address.
  const oauthClient = await ins(
    `INSERT INTO oauth_client (org_id, name, redirect_uris) VALUES ($1, $2, ARRAY['https://claude.ai/api/mcp/auth_callback']) RETURNING id`,
    [id, `Assistant ${fx.slug}`],
  );
  const oauthGrant = await ins(
    `INSERT INTO oauth_grant (org_id, user_id, client_id, scopes, hostname)
     VALUES ($1, $2, $3, ARRAY['mcp:read'], $4) RETURNING id`,
    [id, admin.id, oauthClient, `maps-${fx.slug}.example.org`],
  );
  await pool.query(
    `INSERT INTO oauth_pending (org_id, client_id, handle_hash, redirect_uri, code_challenge, resource, scopes, hostname, expires_at)
     VALUES ($1, $2, $3, 'https://claude.ai/api/mcp/auth_callback', 'c', $4, ARRAY['mcp:read'], $5, now() + interval '10 minutes')`,
    [id, oauthClient, `pending-${fx.slug}-${randomUUID()}`, `https://maps-${fx.slug}.example.org/mcp`, `maps-${fx.slug}.example.org`],
  );
  await pool.query(
    `INSERT INTO oauth_code (org_id, grant_id, client_id, code_hash, redirect_uri, code_challenge, resource, expires_at)
     VALUES ($1, $2, $3, $4, 'https://claude.ai/api/mcp/auth_callback', 'c', $5, now() + interval '1 minute')`,
    [id, oauthGrant, oauthClient, `ocode-${fx.slug}-${randomUUID()}`, `https://maps-${fx.slug}.example.org/mcp`],
  );
  await pool.query(
    `INSERT INTO oauth_token (org_id, grant_id, kind, token_hash, resource, expires_at)
     VALUES ($1, $2, 'access', $3, $4, now() + interval '1 hour')`,
    [id, oauthGrant, `otoken-${fx.slug}-${randomUUID()}`, `https://maps-${fx.slug}.example.org/mcp`],
  );
  await pool.query(
    `INSERT INTO assistant_create_event (org_id, grant_id, user_id, request_id) VALUES ($1, $2, $3, $4)`,
    [id, oauthGrant, admin.id, `seed-${fx.slug}`],
  );
  // An assistant bulk edit batch and one journal row.
  const editBatch = await ins(
    `INSERT INTO assistant_edit_batch (org_id, user_id, grant_id, item_id, layer_key, kind, operation, plan_hash, plan_as_of, schema_hash, expires_at)
     VALUES ($1, $2, $3, $4, 'l1', 'add_field', '{}'::jsonb, $5, now(), 'seed', now() + interval '1 day') RETURNING id`,
    [id, admin.id, oauthGrant, layer, `seed-${fx.slug}`],
  );
  await pool.query(
    `INSERT INTO assistant_edit_row (batch_id, org_id, entity) VALUES ($1, $2, $3)`,
    [editBatch, id, randomUUID()],
  );
  // A frozen restore search of the org's admin, with one record in it.
  const restoreSearch = await ins(
    `INSERT INTO restore_search (org_id, item_id, layer_key, user_id, from_time, to_time, candidates, expires_at)
     VALUES ($1, $2, $3, $4, now() - interval '2 hours', now() - interval '1 hour', 1, now() + interval '1 day') RETURNING id`,
    [id, layer, fx.layerId, admin.id],
  );
  fx.jobs.restoreSearch = restoreSearch;
  const restoreEntity = randomUUID();
  fx.jobs.restoreEntity = restoreEntity;
  await pool.query(
    `INSERT INTO restore_candidate (search_id, org_id, entity, kind, first_tx, last_tx, edit_count, editors, last_obs, loc)
     VALUES ($1, $2, $3, 'changed', now() - interval '90 minutes', now() - interval '80 minutes', 1, ARRAY[$4::text], $5, ST_SetSRID(ST_MakePoint(1, 1), 4326))`,
    [restoreSearch, id, restoreEntity, admin.id, randomUUID()],
  );
  // A finished restore of the org's admin, with one record in it.
  const restoreRun = await ins(
    `INSERT INTO restore_run (org_id, item_id, layer_key, user_id, from_time, to_time, mode, status, finished_at)
     VALUES ($1, $2, $3, $4, now() - interval '2 hours', now() - interval '1 hour', 'fields', 'applied', now()) RETURNING id`,
    [id, layer, fx.layerId, admin.id],
  );
  fx.jobs.restoreRun = restoreRun;
  await pool.query(
    `INSERT INTO restore_run_row (run_id, org_id, entity, action, written_obs) VALUES ($1, $2, $3, 'update', $4)`,
    [restoreRun, id, randomUUID(), randomUUID()],
  );
  await pool.query(
    `INSERT INTO restore_run_pick (run_id, org_id, picked) VALUES ($1, $2, '[]'::jsonb)`,
    [restoreRun, id],
  );
  // An AGO connection owned by the org (multi mode scopes these per
  // org). The host differs per org so a leak shows in a response.
  const agoHost = `ago-${fx.slug}.example.test`;
  fx.jobs.agoConnection = await ins(
    `INSERT INTO ago_oauth_connection (org_url, org_host, org_id, display_name, client_id, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [`https://${agoHost}`, agoHost, id, `AGO ${marker(key)}`, `client-${fx.slug}`, admin.id],
  );
  fx.secrets.push(agoHost);
  if (map) {
    fx.jobs.offline = await ins(
      `INSERT INTO offline_package (org_id, item_id, area_id, created_by, status, bbox, min_zoom, max_zoom, source_url)
       VALUES ($1, $2, 'area-1', $3, 'ready', ARRAY[-118,33,-116,35]::double precision[], 1, 10, 'https://example.test/{z}/{x}/{y}.png') RETURNING id`,
      [id, map, admin.id],
    );
    // A person's own offline area on that map.
    await ins(
      `INSERT INTO offline_request (org_id, item_id, user_id, area_id, name, bbox, min_zoom, max_zoom, basemap_ids)
       VALUES ($1, $2, $3, 'u-seed', 'Seed area', ARRAY[-118,33,-116,35]::double precision[], 0, 10, ARRAY[]::uuid[]) RETURNING id`,
      [id, map, admin.id],
    );
  }
  // The provider account check keeps a person's provider token and the sign-in app's secret, both encrypted.
  await ins(
    `INSERT INTO provider_token (user_id, org_id, alias, ciphertext, iv) VALUES ($1, $2, 'seed-idp', 'v2.0000000000000000.AAAA', 'AAAAAAAAAAAAAAAA')
     RETURNING user_id AS id`,
    [admin.id, id],
  );
  await ins(
    `INSERT INTO provider_check_secret (org_id, alias, ciphertext, iv) VALUES ($1, 'seed-idp', 'v2.0000000000000000.AAAA', 'AAAAAAAAAAAAAAAA')
     RETURNING alias AS id`,
    [id],
  );
  // The end dates an admin entered for those client secrets.
  await ins(
    `INSERT INTO provider_secret_expiry (org_id, alias, kind, expires_on) VALUES ($1, 'seed-idp', 'signin', '2030-01-01')
     RETURNING alias AS id`,
    [id],
  );
  // What the portal expects of a SAML method.
  await ins(
    `INSERT INTO provider_saml_pin (org_id, alias, entity_id) VALUES ($1, 'seed-idp', 'https://idp.example.test/saml')
     RETURNING alias AS id`,
    [id],
  );
  // When everyone on that method was last signed out.
  await ins(
    `INSERT INTO provider_saml_sign_out (org_id, alias, signed_out_at) VALUES ($1, 'seed-idp', '2030-01-01T00:00:00Z')
     RETURNING alias AS id`,
    [id],
  );
  fx.jobs.export = await ins(
    `INSERT INTO org_export (org_id, requested_by, scope, formats, status, storage_key, size_bytes)
     VALUES ($1, $2, 'org', ARRAY['csv'], 'ready', $3, 10) RETURNING id`,
    [id, admin.id, `org-export/o/${id}/${randomUUID()}`],
  );
  // A finished travel time batch (#1359). Finished, so the one-active-batch
  // index does not stop a probe from queueing another.
  fx.jobs.travel = await ins(
    `INSERT INTO travel_time_job (org_id, user_id, state, params, total, drawn)
     VALUES ($1, $2, 'succeeded', '{"title":"seed"}'::jsonb, 1, 1) RETURNING id`,
    [id, admin.id],
  );
  // A finished map book. Finished, so the one-active-book index does
  // not stop a probe from queueing another. Its stored file is a key
  // only; nothing downloads it.
  fx.jobs.mapBook = await ins(
    `INSERT INTO map_book_job (org_id, user_id, state, title, map_id, storage_key, size_bytes, finished_at, expires_at)
     VALUES ($1, $2, 'succeeded', 'seed', $3, $4, 10, now(), now() + interval '7 days') RETURNING id`,
    [id, admin.id, randomUUID(), `org-export/o/${id}/${randomUUID()}`],
  );
  // A layer feed owned by the org (#871). The host differs per org so a
  // leak shows in a response.
  const feedHost = `feed-${fx.slug}.example.test`;
  fx.jobs.feed = await ins(
    `INSERT INTO feed_refresh (org_id, item_id, layer_id, created_by, url, format, interval_minutes, mode, next_run_at)
     VALUES ($1, $2, $3, $4, $5, 'geojson', 60, 'replace', now()) RETURNING id`,
    [id, layer, LAYER_ID, admin.id, `https://${feedHost}/f.geojson`],
  );
  fx.secrets.push(feedHost);
  const script = fx.items['script:private'];
  if (script) {
    fx.jobs.script = await ins(
      `INSERT INTO script_run (id, script_id, org_id, user_id, state) VALUES (gen_random_uuid(), $1, $2, $3, 'succeeded') RETURNING id`,
      [script, id, admin.id],
    );
  }
  for (const v of Object.values(fx.jobs)) fx.secrets.push(v);
  fx.attachmentKey = randomUUID();
  fx.secrets.push(fx.attachmentKey);
  // An attachment on the first private feature. The bytes live in the
  // in-memory store under the same key.
  fx.attachmentId = await ins(
    `INSERT INTO feature_attachment (item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_by)
     VALUES ($1, $2, $3, 'photo.txt', 'text/plain', 5, $4, $5, $6) RETURNING id`,
    [
      layer,
      LAYER_ID,
      fx.featureIds[0],
      `feature-attachment/${fx.attachmentKey}`,
      `/api/portal/storage/private/feature-attachment/${fx.attachmentKey}`,
      admin.id,
    ],
  );
  fx.secrets.push(fx.attachmentId);
  // The attachment's key is in the older layout, with no org in it. As
  // after the usage backfill, the ledger records which org owns it;
  // with many organizations that row is what lets its owner read it.
  await ins(
    `INSERT INTO storage_object (key, org_id, kind, bytes, item_id)
     VALUES ($1, $2, 'feature-attachment', 5, $3) RETURNING key AS id`,
    [`feature-attachment/${fx.attachmentKey}`, id, layer],
  );
  // A file a move's clean-up removed, waiting for the 7-day sweep. It points at the attachment's object,
  // whose bytes the suite puts in the test store, so the owner's download answers 200.
  fx.trashFileId = await ins(
    `INSERT INTO feature_attachment_trash (id, org_id, item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_at, created_by, deleted_by)
     VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'trashed.txt', 'text/plain', 5, $4, 'u', now(), $5, $5) RETURNING id`,
    [id, layer, LAYER_ID, `feature-attachment/${fx.attachmentKey}`, admin.id],
  );
  fx.secrets.push(fx.trashFileId);
  // One row of every other table that carries an org id, so a list or
  // lookup probe on it cannot pass because the table is empty (see
  // seed-coverage.ts). The values are inert placeholders.
  const form = fx.items['form:private'];
  const rows: Array<[string, unknown[]]> = [
    [
      `INSERT INTO org_ai_provider (org_id, provider, model, encrypted_secret, encrypted_secret_iv, updated_by)
       VALUES ($1, 'openai', 'seed-model', 'seed-not-a-secret', 'seed-iv', $2)`,
      [id, admin.id],
    ],
    [
      `INSERT INTO org_ai_settings (org_id, chat_enabled, updated_by) VALUES ($1, false, $2)`,
      [id, admin.id],
    ],
    [`INSERT INTO ai_usage_daily (org_id, user_id, day, calls) VALUES ($1, $2, current_date, 1)`, [id, admin.id]],
    [`INSERT INTO storage_reservation (id, org_id, bytes, purpose) VALUES (gen_random_uuid(), $1, 1, 'seed')`, [id]],
    [`INSERT INTO org_storage_usage (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [id]],
    [
      `INSERT INTO layer_storage_usage (item_id, layer_key, org_id) VALUES ($1, $2, $3)
       ON CONFLICT (item_id, layer_key) DO NOTHING`,
      [layer, LAYER_ID, id],
    ],
    [
      `INSERT INTO item_source_fingerprint (item_id, org_id, fingerprint) VALUES ($1, $2, $3)
       ON CONFLICT (item_id) DO NOTHING`,
      [layer, id, `seed-${id}`],
    ],
    [
      `INSERT INTO provider_group_seen (org_id, alias, provider_group_id, label) VALUES ($1, 'seed', 'seed-group', 'Seed')
       ON CONFLICT DO NOTHING`,
      [id],
    ],
    [`INSERT INTO search_index_build (org_id, status) VALUES ($1, 'succeeded')`, [id]],
    [
      `INSERT INTO route_fill_job (org_id, item_id, layer_id, feature_id, route_key) VALUES ($1, $2, $3, gen_random_uuid(), 'seed')`,
      [id, layer, LAYER_ID],
    ],
    [
      `INSERT INTO notification_template (org_id, type, channel, subject, body_text, body_html)
       VALUES ($1, 'share-created', 'email', 'seed', 'seed', '<p>seed</p>')`,
      [id],
    ],
    [
      `INSERT INTO map_icon_upload (storage_key, storage_url, label, file_name, size_bytes, org_id, created_by)
       VALUES ($1, '/seed', 'seed', 'seed.png', 1, $2, $3)`,
      [`map-icon/${randomUUID()}`, id, admin.id],
    ],
    [`INSERT INTO feedback (id, message, org_id, user_id) VALUES (gen_random_uuid(), 'seed feedback', $1, $2)`, [id, admin.id]],
    [`INSERT INTO org_provisioning (org_id, step, status) VALUES ($1, 'seed', 'done')`, [id]],
    [`INSERT INTO org_entitlement (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [id]],
    [`INSERT INTO org_import (org_id, source_hash, state) VALUES ($1, 'seed', 'complete')`, [id]],
    [
      `INSERT INTO org_import_key (import_id, org_id, key)
       VALUES ((SELECT id FROM org_import WHERE org_id = $1 LIMIT 1), $1, $2)`,
      [id, `seed-${randomUUID()}`],
    ],
    [
      `INSERT INTO org_storage_hold (org_id, key, bytes, expires_at) VALUES ($1, $2, 1, now() + interval '1 day')`,
      [id, `seed-${randomUUID()}`],
    ],
    [`INSERT INTO org_usage_event (org_id, threshold, used_bytes, limit_bytes) VALUES ($1, 80, 1, 1)`, [id]],
    [
      `INSERT INTO area_of_interest (id, org_id, geom, square_meters, bytes)
       VALUES ($1, $2, ST_GeomFromText('POINT(0 0)', 4326), 0, 32)`,
      [randomUUID().replace(/-/g, ''), id],
    ],
    [
      `INSERT INTO operator_request (key, action, request_hash, status, org_id)
       VALUES ($1, 'seed', 'seed', 'done', $2)`,
      [`seed-${randomUUID()}`, id],
    ],
  ];
  if (form) {
    rows.push([
      `INSERT INTO form_submission (form_id, org_id, client_id, schema_version, response, submitted_by, captured_at)
       VALUES ($1, $2, $3, 1, '{}'::jsonb, $4, now())`,
      [form, id, randomUUID(), admin.id],
    ]);
  }
  for (const [sql, params] of rows) await pool.query(sql, params);
  // The ledger has been filled once, as after the first fill on a
  // real install, so the strict rule for older keys applies.
  await ins(
    `INSERT INTO system_setting (key, value) VALUES ('storage_usage.ledger_filled', '{"at":"seed"}'::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value RETURNING key AS id`,
    [],
  );
  fx.notificationId = await ins(
    `INSERT INTO notification (user_id, type, payload, channel, address, status)
     VALUES ($1, 'share-created', $2::jsonb, 'email', $3, 'sent') RETURNING id`,
    [admin.id, JSON.stringify({ note: marker(key) }), admin.email],
  );
  fx.secrets.push(fx.notificationId);
  return fx;
}

/**
 * Where each layer's features sit. The private layers of A and B are
 * far apart and far from the public ones, so an extent or a clip that
 * used another org's private layer shows up in a bbox.
 */
export const AREAS = {
  A: { private: [10, 50], public: [-117, 34] },
  B: { private: [140, -35], public: [-116.5, 34] },
} as const;

/** Where the seeded network's two pipes start: near the org's private area, clear of its points. */
export function pipesOrigin(key: OrgKey): [number, number] {
  const [x, y] = AREAS[key === 'B' ? 'B' : 'A'].private;
  return [x + 0.2, y + 0.2];
}

function pointFor(key: OrgKey, access: 'private' | 'public', offset: number): [number, number] {
  const [x, y] = AREAS[key === 'B' ? 'B' : 'A'][access];
  return [x + offset, y + offset];
}

function featureIdsOf(body: unknown): string[] {
  const listed = (body as { globalIds?: unknown } | undefined)?.globalIds;
  if (Array.isArray(listed)) return listed.filter((v): v is string => typeof v === 'string');
  const out: string[] = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      for (const k of ['globalId', 'id', 'fid']) {
        if (typeof o[k] === 'string' && /^[0-9a-f-]{36}$/i.test(o[k] as string)) {
          out.push(o[k] as string);
          break;
        }
      }
      for (const val of Object.values(o)) if (typeof val === 'object') visit(val);
    }
  };
  visit(body);
  return [...new Set(out)];
}

function idOf(body: unknown, paths: string[]): string | null {
  for (const p of paths) {
    let v: unknown = body;
    for (const part of p.split('.'))
      v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined;
    if (typeof v === 'string') return v;
  }
  return null;
}

function firstId(body: unknown): string | null {
  const list = Array.isArray(body)
    ? body
    : (body as { snapshots?: unknown[] } | undefined)?.snapshots;
  const first = Array.isArray(list) ? (list[0] as { id?: string } | undefined) : undefined;
  return first?.id ?? null;
}

export async function seedTwoOrgs(
  databaseUrl: string,
  baseUrl: string,
  realm?: {
    add(u: { id: string; username: string; email: string; org: string; orgRole: string }): void;
  },
): Promise<Fixtures> {
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const A = await seedOrg(pool, baseUrl, 'A');
    const B = await seedOrg(pool, baseUrl, 'B');
    const OP = await seedOrg(pool, baseUrl, 'OP');
    for (const fx of [A, B, OP]) {
      for (const u of Object.values(fx.users)) {
        realm?.add({
          id: u.id,
          username: u.username,
          email: u.email,
          org: fx.slug,
          orgRole: u.role,
        });
      }
    }
    return { A, B, OP, baseUrl };
  } finally {
    await pool.end();
  }
}
