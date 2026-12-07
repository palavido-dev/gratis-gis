// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomBytes } from 'node:crypto';

import { safeFetch } from '../common/net-guards.js';
import { decryptCredential, encryptCredential } from '../items/credential-cipher.js';

/**
 * Sign-in to the target ArcGIS org for an export (#870).
 *
 * The import uses the implicit grant, which hands the token to the
 * browser. The export does not: it uses the authorization code grant
 * with PKCE. The browser only ever carries a one-time code, which is
 * useless without the verifier, and the verifier lives in a sealed state
 * value only this server can open. The server trades the code for the
 * token and keeps it, encrypted, on the job row.
 */

export const STATE_TTL_MS = 10 * 60_000;

export interface StatePayload {
  orgId: string;
  userId: string;
  connectionId: string;
  redirectUri: string;
  verifier: string;
  categories: string[];
  expires: number;
}

const stateAad = (userId: string) => `ago-export-state:${userId}`;

export function newPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** `iv.ciphertext`, bound to the signed-in admin. Opaque to the browser. */
export function sealState(p: StatePayload): string {
  const { ciphertext, iv } = encryptCredential(JSON.stringify(p), stateAad(p.userId));
  return `${iv}.${ciphertext}`;
}

export function openState(state: string, userId: string, now = Date.now()): StatePayload | null {
  const dot = state.indexOf('.');
  if (dot < 1 || state.length > 2000) return null;
  try {
    const p = JSON.parse(decryptCredential(state.slice(dot + 1), state.slice(0, dot), stateAad(userId))) as StatePayload;
    if (p.userId !== userId || typeof p.expires !== 'number' || p.expires < now) return null;
    return p;
  } catch {
    return null;
  }
}

export function buildCodeAuthorizeUrl(args: {
  sharingRestBase: string;
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  expirationMinutes: number;
}): string {
  const params = new URLSearchParams({
    client_id: args.clientId,
    response_type: 'code',
    redirect_uri: args.redirectUri,
    state: args.state,
    code_challenge: args.challenge,
    code_challenge_method: 'S256',
    expiration: String(args.expirationMinutes),
  });
  return `${args.sharingRestBase}/oauth2/authorize?${params.toString()}`;
}

export interface TokenReply {
  token: string;
  username: string;
  expiresAt: Date;
}

/** Trade the one-time code for a token. The token is returned to the caller only. */
export async function exchangeCode(args: {
  sharingRestBase: string;
  clientId: string;
  redirectUri: string;
  code: string;
  verifier: string;
  now?: number;
}): Promise<TokenReply> {
  const res = await safeFetch(
    `${args.sharingRestBase}/oauth2/token`,
    {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: args.clientId,
        grant_type: 'authorization_code',
        code: args.code,
        redirect_uri: args.redirectUri,
        code_verifier: args.verifier,
        f: 'json',
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    },
    { maxBytes: 1024 * 1024 },
  );
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('ArcGIS answered the sign-in with a redirect, which is refused.');
  }
  const body = (await res.json().catch(() => null)) as {
    access_token?: string;
    expires_in?: number;
    username?: string;
    error?: { message?: string } | string;
  } | null;
  if (!res.ok || !body?.access_token || !body.username) {
    const why = typeof body?.error === 'string' ? body.error : body?.error?.message;
    throw new Error(`ArcGIS did not give a token${why ? `: ${why}` : '.'}`);
  }
  const now = args.now ?? Date.now();
  const secs = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 1800;
  return { token: body.access_token, username: body.username, expiresAt: new Date(now + secs * 1000) };
}
