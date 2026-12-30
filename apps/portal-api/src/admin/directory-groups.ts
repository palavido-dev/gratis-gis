// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { safeFetch } from '../common/net-guards.js';
import { ProviderCheckService } from '../auth/provider-check.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { ANY_TENANTS, microsoftTenantOf } from './microsoft-tenant.js';

/** The Microsoft Graph permission that is enough to list group names. Application permission, with admin consent. */
export const GRAPH_GROUPS_PERMISSION = 'Group.ReadBasic.All';

const GRAPH = 'https://graph.microsoft.com';
const GROUPS_PATH = '/v1.0/groups';
const PAGE_SIZE = 25;
const MAX_QUERY = 60;
const MAX_RESPONSE_BYTES = 512 * 1024;
const TOKEN_TTL_CAP_MS = 5 * 60_000;
const NAMES_BUDGET_MS = 10_000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DirectoryGroup {
  id: string;
  name: string;
}

/** Why a lookup gave no list, in the words the page maps to a plain sentence. */
export type DirectoryGroupsReason =
  | 'not_microsoft'
  | 'no_secret'
  | 'secret_rejected'
  | 'no_permission'
  | 'unavailable';

export type DirectoryGroupsResult =
  | { ok: true; groups: DirectoryGroup[]; next: string | null; permission: string }
  | { ok: false; reason: DirectoryGroupsReason; permission: string };

/** Strip what could change the meaning of a Graph search phrase. Empty when nothing is left. */
export function cleanQuery(q: unknown): string {
  if (typeof q !== 'string') return '';
  return q
    .replace(/["\\]/g, ' ')
    .split('')
    .map((ch) => (ch.charCodeAt(0) < 32 ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_QUERY);
}

/** The first page's address: security groups only, newest names first by Graph's own order, with a search when asked. */
export function firstPageUrl(q: string): string {
  const params = new URLSearchParams();
  params.set('$select', 'id,displayName');
  params.set('$filter', 'securityEnabled eq true');
  params.set('$top', String(PAGE_SIZE));
  if (q !== '') params.set('$search', `"displayName:${q}"`);
  return `${GRAPH}${GROUPS_PATH}?${params.toString()}`;
}

/**
 * Whether a paging address is one Graph gave for the groups list. The browser hands it back, so it is never
 * trusted: only the exact host and path are fetched.
 */
export function isGroupsPageUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.host === 'graph.microsoft.com' && u.pathname === GROUPS_PATH && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

export function encodeCursor(nextLink: string): string {
  return Buffer.from(nextLink, 'utf8').toString('base64url');
}

export function decodeCursor(cursor: unknown): string | null {
  if (typeof cursor !== 'string' || cursor === '' || cursor.length > 4096) return null;
  const url = Buffer.from(cursor, 'base64url').toString('utf8');
  return isGroupsPageUrl(url) ? url : null;
}

/** Read the list out of a Graph answer, keeping only an id and a name for each group. */
export function parseGroups(json: unknown): { groups: DirectoryGroup[]; nextLink: string | null } {
  const o = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
  const value = Array.isArray(o.value) ? o.value : [];
  const groups: DirectoryGroup[] = [];
  for (const g of value) {
    if (typeof g !== 'object' || g === null) continue;
    const r = g as Record<string, unknown>;
    if (typeof r.id !== 'string' || r.id === '') continue;
    const name = typeof r.displayName === 'string' ? r.displayName.trim().slice(0, 120) : '';
    groups.push({ id: r.id, name: name === '' ? r.id : name });
  }
  groups.sort((a, b) => a.name.localeCompare(b.name));
  const next = typeof o['@odata.nextLink'] === 'string' && isGroupsPageUrl(o['@odata.nextLink']) ? (o['@odata.nextLink'] as string) : null;
  return { groups, nextLink: next };
}

/** What a failed answer from Microsoft's token address means, from its error codes. */
export function tokenFailure(status: number, text: string): DirectoryGroupsReason {
  if (/AADSTS(7000215|7000222|7000218|700016|70002|50126)|invalid_client|unauthorized_client/i.test(text)) return 'secret_rejected';
  if (status === 400 || status === 401) return 'secret_rejected';
  return 'unavailable';
}

export interface GraphDeps {
  /** Ask Microsoft's token address for an app-only Graph token. Throws a DirectoryGroupsReason string on failure. */
  token(tokenUrl: string, clientId: string, secret: string): Promise<{ accessToken: string; ttlMs: number }>;
  /** One authorized GET to a Graph groups address. */
  get(url: string, accessToken: string): Promise<{ status: number; json: unknown }>;
}

export const liveGraph: GraphDeps = {
  async token(tokenUrl, clientId, secret) {
    let res: Response;
    try {
      res = await safeFetch(
        tokenUrl,
        {
          method: 'POST',
          signal: AbortSignal.timeout(8000),
          redirect: 'error',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: secret,
            scope: `${GRAPH}/.default`,
          }).toString(),
        },
        { maxBytes: 64 * 1024 },
      );
    } catch {
      throw 'unavailable';
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) throw tokenFailure(res.status, text);
    try {
      const j = JSON.parse(text) as { access_token?: unknown; expires_in?: unknown };
      if (typeof j.access_token !== 'string' || j.access_token === '') throw new Error('no token');
      const secs = typeof j.expires_in === 'number' ? j.expires_in : 600;
      return { accessToken: j.access_token, ttlMs: Math.min(Math.max(secs - 60, 30) * 1000, TOKEN_TTL_CAP_MS) };
    } catch {
      throw 'unavailable';
    }
  },
  async get(url, accessToken) {
    const res = await safeFetch(
      url,
      {
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', consistencylevel: 'eventual' },
      },
      { maxBytes: MAX_RESPONSE_BYTES },
    );
    const json = (await res.json().catch(() => null)) as unknown;
    return { status: res.status, json };
  },
};

/**
 * Looks up the names of a directory's groups so an admin can pick one instead of pasting its ID. It uses the
 * client secret the provider check already keeps (stored encrypted, read only here on the server) to ask Microsoft
 * Graph for an app-only token, and it sends the browser only group IDs and names, never the secret or the token.
 * The token is kept in memory for a few minutes so typing in the search box does not ask Microsoft every time.
 */
@Injectable()
export class DirectoryGroupsService {
  private readonly log = new Logger(DirectoryGroupsService.name);
  private readonly tokens = new Map<string, { accessToken: string; until: number }>();

  /** The two calls to Microsoft. A field so tests can stand in for the network. */
  graph: GraphDeps = liveGraph;

  constructor(
    private readonly keycloak: KeycloakAdminService,
    private readonly check: ProviderCheckService,
  ) {}

  async list(orgId: string, alias: string, input: { q?: unknown; cursor?: unknown }): Promise<DirectoryGroupsResult> {
    const permission = GRAPH_GROUPS_PERMISSION;
    const fail = (reason: DirectoryGroupsReason): DirectoryGroupsResult => ({ ok: false, reason, permission });
    const provider = await this.keycloak.getOidcProvider(alias);
    const tenant = microsoftTenantOf(provider.tokenUrl);
    if (tenant === null || ANY_TENANTS.has(tenant)) return fail('not_microsoft');
    const secret = await this.check.readClientSecret(orgId, alias);
    if (secret === null || secret === '') return fail('no_secret');

    const page = input.cursor !== undefined && input.cursor !== '' ? decodeCursor(input.cursor) : firstPageUrl(cleanQuery(input.q));
    if (page === null) return fail('unavailable');

    // The key holds a hash of the token address, client ID and secret, so a changed tenant or secret never reuses an old token.
    const key = `${orgId}:${alias}:${createHash('sha256').update(`${provider.tokenUrl}\n${provider.clientId}\n${secret}`).digest('hex')}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      let accessToken: string;
      const cached = this.tokens.get(key);
      if (cached && cached.until > Date.now()) {
        accessToken = cached.accessToken;
      } else {
        try {
          const t = await this.graph.token(provider.tokenUrl, provider.clientId, secret);
          accessToken = t.accessToken;
          this.tokens.set(key, { accessToken, until: Date.now() + t.ttlMs });
          if (this.tokens.size > 500) this.tokens.clear();
        } catch (e) {
          return fail(e === 'secret_rejected' ? 'secret_rejected' : 'unavailable');
        }
      }
      let answer: { status: number; json: unknown };
      try {
        answer = await this.graph.get(page, accessToken);
      } catch {
        return fail('unavailable');
      }
      if (answer.status === 401 && attempt === 0) {
        // The token went stale before its time: ask for a new one once.
        this.tokens.delete(key);
        continue;
      }
      if (answer.status === 403) {
        // A permission just granted only shows in a new token, so never keep the old one after this answer.
        this.tokens.delete(key);
        return fail('no_permission');
      }
      if (answer.status < 200 || answer.status >= 300) {
        this.log.warn(`Group lookup for ${alias} got ${answer.status} from Microsoft Graph.`);
        return fail('unavailable');
      }
      const { groups, nextLink } = parseGroups(answer.json);
      return { ok: true, groups, next: nextLink === null ? null : encodeCursor(nextLink), permission };
    }
    return fail('unavailable');
  }

  /**
   * The names of up to 20 groups the admin already mapped (pasted IDs), so the page can show them. Looks each ID
   * up on its own. An ID Microsoft does not answer for is simply left out; nothing here ever fails the page.
   */
  async names(orgId: string, alias: string, ids: string[]): Promise<{ ok: true; names: Record<string, string> } | { ok: false; reason: DirectoryGroupsReason }> {
    const wanted = [...new Set(ids.filter((i) => GUID.test(i)).map((i) => i.toLowerCase()))].slice(0, 20);
    if (wanted.length === 0) return { ok: true, names: {} };
    const provider = await this.keycloak.getOidcProvider(alias);
    const tenant = microsoftTenantOf(provider.tokenUrl);
    if (tenant === null || ANY_TENANTS.has(tenant)) return { ok: false, reason: 'not_microsoft' };
    const secret = await this.check.readClientSecret(orgId, alias);
    if (secret === null || secret === '') return { ok: false, reason: 'no_secret' };
    const key = `${orgId}:${alias}:${createHash('sha256').update(`${provider.tokenUrl}\n${provider.clientId}\n${secret}`).digest('hex')}`;
    let accessToken: string;
    const cached = this.tokens.get(key);
    if (cached && cached.until > Date.now()) {
      accessToken = cached.accessToken;
    } else {
      try {
        const t = await this.graph.token(provider.tokenUrl, provider.clientId, secret);
        accessToken = t.accessToken;
        this.tokens.set(key, { accessToken, until: Date.now() + t.ttlMs });
      } catch (e) {
        return { ok: false, reason: e === 'secret_rejected' ? 'secret_rejected' : 'unavailable' };
      }
    }
    const names: Record<string, string> = {};
    let denied = false;
    // All the lookups run together and share about 10 seconds. One that is not back in time is left without a name.
    const work = Promise.all(
      wanted.map(async (id) => {
        try {
          const a = await this.graph.get(`${GRAPH}${GROUPS_PATH}/${id}?$select=id,displayName`, accessToken);
          if (a.status === 403) {
            denied = true;
            return;
          }
          const o = typeof a.json === 'object' && a.json !== null ? (a.json as Record<string, unknown>) : {};
          if (a.status >= 200 && a.status < 300 && typeof o.displayName === 'string' && o.displayName.trim() !== '') {
            names[id] = o.displayName.trim().slice(0, 120);
          }
        } catch {
          /* leave this one without a name */
        }
      }),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, NAMES_BUDGET_MS)))]);
    if (timer) clearTimeout(timer);
    if (denied) {
      this.tokens.delete(key);
      return { ok: false, reason: 'no_permission' };
    }
    return { ok: true, names };
  }
}
