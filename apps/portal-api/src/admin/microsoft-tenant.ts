// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException, BadRequestException } from '@nestjs/common';

import { safeFetch } from '../common/net-guards.js';

/**
 * Tenant names Microsoft accepts that stand for "any account": with one of
 * them in a sign-in address, anyone with a Microsoft account can sign in.
 */
export const ANY_TENANTS = new Set(['common', 'organizations', 'consumers']);

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const MS = 'https://login.microsoftonline.com';

/** The tenant in a Microsoft sign-in address, lower case, or null when it is not one. */
export function microsoftTenantOf(url: string | undefined | null): string | null {
  const m = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\//i.exec(url ?? '');
  return m?.[1]?.toLowerCase() ?? null;
}

/**
 * Which known provider a sign-in address belongs to, for the look of the
 * sign-in button ("Sign in with Microsoft" and "Sign in with Google" follow
 * each company's own button). Decided from the address, never from the name
 * an admin typed. Null for any other provider. The theme reads it from the
 * `kcTheme-kind` setting; keep the hosts in step with `idp_kind` in
 * infra/keycloak/reconcile-sign-in.py and `idp_kind` in infra/nas-init.py.
 */
export const THEME_KIND_KEY = 'kcTheme-kind';
export function idpThemeKind(authorizationUrl: string | undefined | null): 'microsoft' | 'google' | null {
  let host = '';
  try {
    host = new URL(authorizationUrl ?? '').hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === 'login.microsoftonline.com') return 'microsoft';
  if (host === 'accounts.google.com') return 'google';
  return null;
}

/** The any-account tenant ("common", "organizations" or "consumers") an address names, or null. */
export function anyTenantNamed(authorizationUrl: string | undefined | null, tokenUrl: string | undefined | null): string | null {
  for (const u of [authorizationUrl, tokenUrl]) {
    const t = microsoftTenantOf(u);
    if (t !== null && ANY_TENANTS.has(t)) return t;
  }
  return null;
}

/**
 * Refuse Microsoft addresses that do not name one tenant: "common",
 * "organizations" and "consumers", or an authorize and a token address for
 * different tenants. Addresses that are not Microsoft's pass.
 */
export function assertSpecificMicrosoftTenant(authorizationUrl: string, tokenUrl: string): void {
  const a = microsoftTenantOf(authorizationUrl);
  const b = microsoftTenantOf(tokenUrl);
  if ((a !== null && ANY_TENANTS.has(a)) || (b !== null && ANY_TENANTS.has(b))) {
    throw new BadRequestException(
      'Use your own directory (tenant) ID in the Microsoft addresses. "common", "organizations" and "consumers" let anyone with a Microsoft account sign in.',
    );
  }
  if (a !== null && b !== null && a !== b) {
    throw new BadRequestException('The authorize and token addresses name different Microsoft tenants. They must name the same one.');
  }
}

export interface MicrosoftEndpoints {
  /** The tenant's ID, taken from the issuer, never the name that was asked for. */
  tenantId: string;
  authorizationUrl: string;
  tokenUrl: string;
  issuer: string;
  jwksUrl: string;
  logoutUrl: string | null;
}

/**
 * Read a tenant's own discovery document. `tenant` may be the tenant ID or one
 * of its domain names; the answer carries the real ID.
 */
export async function readMicrosoftEndpoints(tenant: string): Promise<MicrosoftEndpoints> {
  const asked = tenant.trim().toLowerCase();
  if (ANY_TENANTS.has(asked)) throw new BadRequestException('Use your own directory (tenant) ID.');
  if (!GUID.test(asked) && !DOMAIN.test(asked)) {
    throw new BadRequestException('The tenant must be a directory (tenant) ID or a domain name.');
  }
  let doc: Record<string, unknown>;
  try {
    const res = await safeFetch(
      `${MS}/${encodeURIComponent(asked)}/v2.0/.well-known/openid-configuration`,
      { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' }, redirect: 'error' },
      { maxBytes: 64 * 1024 },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new BadRequestException(
        res.status === 400 || res.status === 404
          ? 'Microsoft does not know that tenant. Check the directory (tenant) ID.'
          : `Microsoft answered ${res.status} for that tenant. Try again in a moment.`,
      );
    }
    doc = (await res.json()) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    throw new BadGatewayException('Could not reach Microsoft to read the tenant\'s addresses. Nothing was saved. Try again in a moment.');
  }
  const issuer = typeof doc.issuer === 'string' ? doc.issuer : '';
  const m = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0\/?$/i.exec(issuer);
  const tenantId = m?.[1]?.toLowerCase() ?? '';
  const str = (k: string) => (typeof doc[k] === 'string' ? (doc[k] as string) : '');
  const authorizationUrl = str('authorization_endpoint');
  const tokenUrl = str('token_endpoint');
  const jwksUrl = str('jwks_uri');
  if (!GUID.test(tenantId) || !authorizationUrl || !tokenUrl || !jwksUrl) {
    throw new BadRequestException('Microsoft did not return the addresses for that tenant. Check the directory (tenant) ID.');
  }
  for (const u of [authorizationUrl, tokenUrl, jwksUrl]) {
    if (!u.startsWith(`${MS}/`)) throw new BadRequestException('Microsoft returned an unexpected address for that tenant.');
  }
  return { tenantId, authorizationUrl, tokenUrl, issuer, jwksUrl, logoutUrl: str('end_session_endpoint') || null };
}

/**
 * Ask the tenant's token address whether it accepts this client ID and secret.
 * A client-credentials request is enough: a wrong secret or a client that does
 * not exist in the tenant is refused by name, while anything else (a missing
 * consent, an unsupported scope) means the secret itself was accepted.
 *
 * A successful answer carries an access token. It is read as text only to
 * match the AADSTS error codes below: it is never parsed, kept, logged or
 * returned, and the response is not passed on in any error.
 */
export async function assertMicrosoftSecretAccepted(tokenUrl: string, clientId: string, secret: string): Promise<void> {
  let status: number;
  let text: string;
  try {
    const res = await safeFetch(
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
          scope: 'https://graph.microsoft.com/.default',
        }).toString(),
      },
      { maxBytes: 64 * 1024 },
    );
    status = res.status;
    text = await res.text();
  } catch {
    throw new BadGatewayException('Could not reach Microsoft to check the client secret. Nothing was saved. Try again in a moment.');
  }
  if (status >= 200 && status < 300) return;
  if (/AADSTS7000215|AADSTS7000222|AADSTS7000218/.test(text)) {
    throw new BadRequestException('Microsoft does not accept that client secret for this tenant. Copy the secret value (not its ID) from the app registration.');
  }
  if (/AADSTS700016/.test(text)) {
    throw new BadRequestException('That application (client) ID was not found in this tenant. Check the ID and the tenant.');
  }
}

export const SECRET_ID_MESSAGE =
  'That looks like the secret ID. Copy the secret value from the Value column, not the ID next to it. If you did not copy the value when you made the secret, make a new one.';

/** A client secret ID looks like this. The secret itself (the "Value" column) never does. */
export function looksLikeSecretId(secret: string): boolean {
  return GUID.test(secret.trim());
}

/**
 * Check a new Microsoft method before it is saved: the two IDs are not the
 * same value or swapped, the tenant exists, and the tenant accepts the client
 * ID with the secret. Anything wrong is refused with the plain reason, so the
 * first sign-in does not fail with a Microsoft error code. Nothing is saved
 * when this throws. The answer carries the tenant's own addresses.
 */
export async function checkNewMicrosoftMethod(
  input: { tenant: string; clientId: string; secret: string },
  deps: {
    readEndpoints: (tenant: string) => Promise<MicrosoftEndpoints>;
    assertSecret: (tokenUrl: string, clientId: string, secret: string) => Promise<void>;
  },
): Promise<MicrosoftEndpoints> {
  const tenant = input.tenant.trim();
  const clientId = input.clientId.trim();
  if (tenant.toLowerCase() === clientId.toLowerCase()) {
    throw new BadRequestException(
      'The directory (tenant) ID and the application (client) ID are the same value. They are two different IDs, both on the Overview page of the app registration.',
    );
  }
  if (looksLikeSecretId(input.secret)) {
    throw new BadRequestException(SECRET_ID_MESSAGE);
  }
  let found: MicrosoftEndpoints;
  try {
    found = await deps.readEndpoints(tenant);
  } catch (e) {
    if (e instanceof BadRequestException && GUID.test(clientId)) {
      // Two IDs typed into each other's boxes: the "tenant" is not one, but the client ID is.
      const other = await deps.readEndpoints(clientId).catch(() => null);
      if (other !== null) {
        throw new BadRequestException(
          'The two IDs look swapped. The value in the application (client) ID box is your directory (tenant) ID. Put it in the directory box, and the other value in the application box.',
        );
      }
    }
    throw e;
  }
  await deps.assertSecret(found.tokenUrl, clientId, input.secret);
  return found;
}
