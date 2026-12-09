// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Helpers for the hosts project: the fixtures the server wrote, the
 * address of each organization, and sign-in by writing the session
 * cookie (there is no Keycloak here).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { BrowserContext } from '@playwright/test';
import { encode } from 'next-auth/jwt';

export type Who = { id: string; email: string; token: string };
type Roles = { admin: Who; contributor: Who; viewer: Who };

export type Fixtures = {
  baseDomain: string;
  slugA: string;
  slugB: string;
  /** The verified custom address of org A, with no port. */
  customHostA: string;
  users: { A: Roles; B: Roles };
  guest: Who & { rowId: string };
  sessionSecret: string;
  items: Record<string, string>;
  features: { view: string; edit: string; download: string };
  /** An attachment on the download-tier layer. */
  attachmentId: string;
  /** An attachment on the layer the guest may only view. */
  viewAttachmentId: string;
  threadId: string | null;
  layerId: string;
};

export const FIXTURES_PATH =
  process.env.E2E_HOSTS_FIXTURES ?? join(__dirname, '.run', 'fixtures.json');

let cached: Fixtures | undefined;
export function fixtures(): Fixtures {
  cached ??= JSON.parse(readFileSync(FIXTURES_PATH, 'utf8')) as Fixtures;
  return cached;
}

/** `http://<label>.<base>/path`; the label is an org slug or `app`. */
export function at(label: string, path = '/'): string {
  return `http://${label}.${fixtures().baseDomain}${path}`;
}

/** `http://<custom host>/path`: an org's own address. */
export function atCustom(host: string, path = '/'): string {
  return `http://${host}${path}`;
}

/**
 * Sign `who` in at every address of the install by setting the
 * NextAuth session cookie the web app would have written after a
 * Keycloak sign-in. The access token is one the test API trusts.
 */
export async function signIn(context: BrowserContext, who: Who, labels: string[]): Promise<void> {
  const f = fixtures();
  const value = await encode({
    secret: f.sessionSecret,
    maxAge: 60 * 60 * 24,
    token: {
      name: who.email,
      email: who.email,
      sub: who.id,
      accessToken: who.token,
      accessTokenExpires: Date.now() + 55 * 60 * 1000,
      lastActive: Date.now(),
    },
  });
  const host = f.baseDomain.replace(/:\d+$/, '');
  await context.addCookies(
    labels.map((label) => ({
      name: 'next-auth.session-token',
      value,
      domain: `${label}.${host}`,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax' as const,
    })),
  );
}

/** A pattern that matches the consent page of an org's own address (any query). */
export function consentUrl(slug: string): RegExp {
  const escaped = at(slug, '/signin/custom').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}`);
}
