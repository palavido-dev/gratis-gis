// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';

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
    return (process.env.KEYCLOAK_INTERNAL_URL ?? process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');
  }
  private get realm(): string {
    return process.env.KEYCLOAK_REALM ?? 'gratis-gis';
  }

  async fetchStoredToken(alias: string, bearer: string): Promise<{ refreshToken: string } | null> {
    try {
      const res = await fetch(`${this.base}/realms/${this.realm}/broker/${encodeURIComponent(alias)}/token`, {
        headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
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

  async endpoint(alias: string): Promise<ProviderEndpoint | null> {
    try {
      const token = await this.adminToken();
      const res = await fetch(
        `${this.base}/admin/realms/${this.realm}/identity-provider/instances/${encodeURIComponent(alias)}`,
        { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) },
      );
      if (!res.ok) return null;
      const rep = (await res.json()) as { config?: { clientId?: string; tokenUrl?: string } };
      const clientId = rep.config?.clientId;
      const tokenUrl = rep.config?.tokenUrl;
      return clientId && tokenUrl ? { clientId, tokenUrl } : null;
    } catch (err) {
      this.log.warn(`Could not read the sign-in method: ${String(err)}`);
      return null;
    }
  }

  async refresh(endpoint: ProviderEndpoint, clientSecret: string, refreshToken: string): Promise<RefreshResult> {
    try {
      const res = await fetch(endpoint.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: endpoint.clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          scope: 'openid profile email offline_access',
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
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

  async dropStoredToken(keycloakUserId: string, alias: string): Promise<void> {
    const token = await this.adminToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const url = `${this.base}/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}/federated-identity/${encodeURIComponent(alias)}`;
    const list = await fetch(
      `${this.base}/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}/federated-identity`,
      { headers, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (!list.ok) throw new Error(`federated identity list ${list.status}`);
    const link = ((await list.json()) as Array<{ identityProvider: string; userId: string; userName: string }>).find(
      (l) => l.identityProvider === alias,
    );
    if (!link) return;
    // Delete then re-create the link: that is the only way to clear the stored token. If the second call fails
    // the link is gone, so it is retried and the failure is loud.
    const del = await fetch(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!del.ok) throw new Error(`federated identity delete ${del.status}`);
    const body = JSON.stringify({ identityProvider: alias, userId: link.userId, userName: link.userName });
    let lastStatus = 0;
    for (let i = 0; i < 3; i += 1) {
      const add = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (add.ok) return;
      lastStatus = add.status;
    }
    this.log.error(`The identity link for ${keycloakUserId} on ${alias} was deleted and could not be re-created (${lastStatus}).`);
    throw new Error(`federated identity re-create ${lastStatus}`);
  }
}
