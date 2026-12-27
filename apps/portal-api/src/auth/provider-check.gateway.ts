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

  async endpoint(alias: string): Promise<ProviderEndpoint | null> {
    try {
      const token = await this.adminToken();
      const res = await fetch(
        `${this.base}/admin/realms/${this.realm}/identity-provider/instances/${encodeURIComponent(alias)}`,
        { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) },
      );
      if (!res.ok) return null;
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
    } catch (err) {
      this.log.warn(`Could not read the sign-in method: ${String(err)}`);
      return null;
    }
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
}
