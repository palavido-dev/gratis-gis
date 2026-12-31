// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';

import { allowedOidcHosts } from '../admin/oidc-url.js';
import { safeFetch } from '../common/net-guards.js';

import type {
  ProviderCheckGateway,
  ProviderEndpoint,
  RefreshResult,
} from './provider-check.service.js';

const TIMEOUT_MS = 8_000;

/**
 * The real calls: Keycloak's broker and admin endpoints, and the provider's
 * token endpoint. Aliases and ids that reach a URL are encoded.
 */
@Injectable()
export class HttpProviderCheckGateway implements ProviderCheckGateway {
  private readonly log = new Logger(HttpProviderCheckGateway.name);

  private get base(): string {
    return (
      process.env.KEYCLOAK_INTERNAL_URL ??
      process.env.KEYCLOAK_URL ??
      'http://localhost:8080'
    ).replace(/\/$/, '');
  }
  private get realm(): string {
    return process.env.KEYCLOAK_REALM ?? 'gratis-gis';
  }

  async fetchStoredToken(alias: string, bearer: string): Promise<{ refreshToken: string } | null> {
    try {
      const res = await fetch(
        `${this.base}/realms/${this.realm}/broker/${encodeURIComponent(alias)}/token`,
        {
          headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { refresh_token?: unknown };
      return typeof body.refresh_token === 'string' && body.refresh_token !== ''
        ? { refreshToken: body.refresh_token }
        : null;
    } catch (err) {
      this.log.warn(`Could not read the stored provider token: ${String(err)}`);
      return null;
    }
  }

  private async adminToken(): Promise<string> {
    const res = await fetch(`${this.base}/realms/${this.realm}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: process.env.KEYCLOAK_ADMIN_CLIENT_ID ?? '',
        client_secret: process.env.KEYCLOAK_ADMIN_CLIENT_SECRET ?? '',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Keycloak admin token ${res.status}`);
    return ((await res.json()) as { access_token: string }).access_token;
  }

  /**
   * The method's client id, token address and scope. Null only when Keycloak answered and the method has no client id
   * or token address (or does not exist). A lookup that FAILED (Keycloak down, the admin call refused) throws, so it is
   * never mistaken for a wrong setting and never cached.
   */
  async endpoint(alias: string): Promise<ProviderEndpoint | null> {
    const token = await this.adminToken();
    const res = await fetch(
      `${this.base}/admin/realms/${this.realm}/identity-provider/instances/${encodeURIComponent(alias)}`,
      { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Keycloak answered ${res.status} when the sign-in method was read`);
    const rep = (await res.json()) as {
      config?: { clientId?: string; tokenUrl?: string; defaultScope?: string };
    };
    const clientId = rep.config?.clientId;
    const tokenUrl = rep.config?.tokenUrl;
    const scopes = (rep.config?.defaultScope ?? 'openid email profile')
      .split(/\s+/)
      .filter(Boolean);
    if (!scopes.includes('offline_access')) scopes.push('offline_access');
    return clientId && tokenUrl ? { clientId, tokenUrl, scope: scopes.join(' ') } : null;
  }

  async refresh(
    endpoint: ProviderEndpoint,
    clientSecret: string,
    refreshToken: string,
  ): Promise<RefreshResult> {
    try {
      // The call carries the client secret and a refresh token, so the address is checked when the call is made,
      // with the same allowance as sign-in methods (OIDC_ALLOWED_HOSTS may name a provider on a private network).
      // No redirects: a redirect would send the secret somewhere else.
      const res = await safeFetch(
        endpoint.tokenUrl,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: endpoint.clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            scope: endpoint.scope,
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: 'error',
        },
        { allowPrivateHosts: allowedOidcHosts() },
      );
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, body };
    } catch {
      return { status: 0, body: null };
    }
  }

  /**
   * End a person's sessions in Keycloak: the browser sessions and the offline ones the phones and plugins hold, so
   * the next refresh fails and they sign in again. The account stays on. Best effort: each step reports failure by
   * throwing only after both were tried.
   */
  async endSessions(keycloakUserId: string): Promise<void> {
    const token = await this.adminToken();
    const headers = { authorization: `Bearer ${token}` };
    const base = `${this.base}/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}`;
    const failures: string[] = [];
    const out = await fetch(`${base}/logout`, { method: 'POST', headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!out.ok) failures.push(`logout ${out.status}`);
    // Offline sessions live under each client's consent; deleting it revokes that client's offline tokens.
    const list = await fetch(`${base}/consents`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (list.ok) {
      const rows = (await list.json()) as Array<{ clientId?: string }>;
      for (const row of rows) {
        if (!row.clientId) continue;
        const del = await fetch(`${base}/consents/${encodeURIComponent(row.clientId)}`, {
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!del.ok && del.status !== 404) failures.push(`consent ${del.status}`);
      }
    } else {
      failures.push(`consents ${list.status}`);
    }
    if (failures.length > 0) throw new Error(`Could not end every session: ${failures.join(', ')}`);
  }

  /**
   * End only the person's sessions that began before `beforeMs` (browser sessions and offline ones the phones hold), so
   * a sign-in made after a provider revoke stays. Verified on Keycloak 26.8.2: sessions list with a start time in
   * milliseconds, and DELETE /sessions/{id} (with isOffline=true for an offline one) ends one session. Throws after
   * trying everything when any step failed.
   */
  async endSessionsBefore(keycloakUserId: string, beforeMs: number): Promise<void> {
    const token = await this.adminToken();
    const headers = { authorization: `Bearer ${token}` };
    const realm = `${this.base}/admin/realms/${this.realm}`;
    const user = `${realm}/users/${encodeURIComponent(keycloakUserId)}`;
    const failures: string[] = [];
    const drop = async (id: string, offline: boolean): Promise<void> => {
      const del = await fetch(`${realm}/sessions/${encodeURIComponent(id)}${offline ? '?isOffline=true' : ''}`, {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!del.ok && del.status !== 404) failures.push(`session ${del.status}`);
    };
    const online = await fetch(`${user}/sessions`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (online.ok) {
      for (const s of (await online.json()) as Array<{ id?: string; start?: number }>) {
        if (s.id && typeof s.start === 'number' && s.start < beforeMs) await drop(s.id, false);
      }
    } else {
      failures.push(`sessions ${online.status}`);
    }
    // Offline sessions are listed per client; the person's consents name the clients that hold any.
    const consents = await fetch(`${user}/consents`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (consents.ok) {
      for (const row of (await consents.json()) as Array<{ clientId?: string }>) {
        if (!row.clientId) continue;
        const found = await fetch(`${realm}/clients?clientId=${encodeURIComponent(row.clientId)}&first=0&max=2`, {
          headers,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!found.ok) {
          failures.push(`client ${found.status}`);
          continue;
        }
        const uuid = ((await found.json()) as Array<{ id?: string; clientId?: string }>).find((c) => c.clientId === row.clientId)?.id;
        if (!uuid) continue;
        const list = await fetch(`${user}/offline-sessions/${encodeURIComponent(uuid)}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!list.ok) {
          failures.push(`offline ${list.status}`);
          continue;
        }
        for (const s of (await list.json()) as Array<{ id?: string; start?: number }>) {
          if (s.id && typeof s.start === 'number' && s.start < beforeMs) await drop(s.id, true);
        }
      }
    } else {
      failures.push(`consents ${consents.status}`);
    }
    if (failures.length > 0) throw new Error(`Could not end every older session: ${failures.join(', ')}`);
  }

  /** Turn the Keycloak account off (read, then write back with enabled false, so nothing else is cleared). */
  async disableUser(keycloakUserId: string): Promise<void> {
    const token = await this.adminToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const url = `${this.base}/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}`;
    const got = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!got.ok) throw new Error(`Keycloak user read ${got.status}`);
    const rep = (await got.json()) as Record<string, unknown>;
    const put = await fetch(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ...rep, enabled: false }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!put.ok) throw new Error(`Keycloak user disable ${put.status}`);
  }

  /**
   * Make a sign-in method able to be checked: Keycloak stores the provider's tokens, the method asks for
   * offline_access, and everyone may read their own stored token (the broker read-token role is added to the
   * realm's default role by the deploy step; this only checks that it is there, and refuses if it is not).
   */
  async prepareProvider(alias: string): Promise<void> {
    const token = await this.adminToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const admin = `${this.base}/admin/realms/${this.realm}`;
    const url = `${admin}/identity-provider/instances/${encodeURIComponent(alias)}`;
    await this.assertReadTokenRole(admin, headers);
    const got = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!got.ok) throw new Error(`sign-in method read ${got.status}`);
    const rep = (await got.json()) as { config?: Record<string, string>; [k: string]: unknown };
    const scopes = (rep.config?.defaultScope ?? 'openid email profile').split(/\s+/).filter(Boolean);
    if (!scopes.includes('offline_access')) scopes.push('offline_access');
    const put = await fetch(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        ...rep,
        storeToken: true,
        addReadTokenRoleOnCreate: true,
        config: { ...(rep.config ?? {}), defaultScope: scopes.join(' ') },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!put.ok) throw new Error(`sign-in method update ${put.status}`);
  }

  /**
   * Stop Keycloak keeping this provider's tokens (the check was switched off). Tokens already stored are left to
   * Keycloak; the scope the method asks for is not narrowed again.
   */
  async releaseProvider(alias: string): Promise<void> {
    const token = await this.adminToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const url = `${this.base}/admin/realms/${this.realm}/identity-provider/instances/${encodeURIComponent(alias)}`;
    const got = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!got.ok) throw new Error(`sign-in method read ${got.status}`);
    const rep = (await got.json()) as Record<string, unknown>;
    if (rep.storeToken !== true && rep.addReadTokenRoleOnCreate !== true) return;
    const put = await fetch(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ...rep, storeToken: false, addReadTokenRoleOnCreate: false }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!put.ok) throw new Error(`sign-in method update ${put.status}`);
  }

  /**
   * The broker read-token role must already be part of the realm's default role. The portal's own account cannot
   * give it (it has no manage-clients right on purpose), so the deploy step does (reconcile-sign-in.py). Without
   * the role nobody can read their stored token, so refuse to switch the check on rather than fail silently.
   */
  private async assertReadTokenRole(admin: string, headers: Record<string, string>): Promise<void> {
    const missing = new Error('the sign-in role is not set up yet. Run the deploy script once, then try again');
    const clients = await fetch(`${admin}/clients?clientId=broker`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const broker = clients.ok ? ((await clients.json()) as Array<{ id: string }>)[0] : undefined;
    if (!broker) throw new Error('broker client not found');
    const roleRes = await fetch(`${admin}/clients/${broker.id}/roles/read-token`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!roleRes.ok) throw new Error(`read-token role ${roleRes.status}`);
    const role = (await roleRes.json()) as { id?: string };
    // The realm's own default role is the one every person holds, whatever it is called (the production template
    // names a role "viewer").
    const realmRes = await fetch(admin, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!realmRes.ok) throw new Error(`realm read ${realmRes.status}`);
    const defaultRole = ((await realmRes.json()) as { defaultRole?: { id?: string } }).defaultRole?.id;
    if (typeof defaultRole !== 'string' || defaultRole === '') throw new Error('the realm has no default role');
    const comps = await fetch(`${admin}/roles-by-id/${encodeURIComponent(defaultRole)}/composites`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!comps.ok) throw new Error(`default role read ${comps.status}`);
    const rows = (await comps.json()) as Array<{ id?: string }>;
    if (!role.id || !rows.some((r) => r.id === role.id)) throw missing;
  }
}
