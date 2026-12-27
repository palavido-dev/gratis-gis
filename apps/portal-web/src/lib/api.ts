// SPDX-License-Identifier: AGPL-3.0-or-later
import { getServerSession } from 'next-auth';
import { headers as requestHeaders } from 'next/headers';
import { redirect } from 'next/navigation';
import { authOptions, type SessionWithToken } from './auth';
import { apiErrorMessage } from './api-error';
import { isSessionStale } from './session-state';
import { assertSafeApiUrl } from './api-path-guard';
import { forwardAddressHeaders } from './tenant-host';
import { refusalPath } from './session-refusal';
import {
  customSessionCookieHeader,
  isCustomHostRequest,
  isCustomSessionRefusal,
} from './custom-host';

const API_BASE = process.env.PORTAL_API_URL ?? 'http://localhost:4000';

/**
 * Server-side fetch against portal-api that forwards the current user's
 * Keycloak access token. Use inside server components and route handlers.
 *
 * If there is no session, redirects to the sign-in flow. The middleware in
 * src/middleware.ts guards protected routes before they reach this code,
 * so in practice we expect a session here, but this is a defense-in-depth
 * backstop.
 */
/**
 * The browser's address as Caddy recorded it, for server-side calls.
 *
 * portal-api rate-limits per client address (trust proxy 1: the last
 * X-Forwarded-For entry). The BFF forwards the header; server-rendered
 * pages called portal-api directly without it, so every visitor of the
 * whole install shared the portal-web container's address and one
 * rate-limit bucket. One person reloading a public page could then get
 * every other public viewer refused. Outside a request (build time)
 * there is nothing to forward.
 */
export async function forwardedForHeader(): Promise<Record<string, string>> {
  try {
    const incoming = await requestHeaders();
    const xff = incoming.get('x-forwarded-for');
    return {
      ...(xff ? { 'x-forwarded-for': xff } : {}),
      ...forwardAddressHeaders(incoming),
    };
  } catch {
    return {};
  }
}

/** True when a 401 says the account's role is not one the portal knows. */
async function isInvalidRoleAnswer(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { code?: unknown };
    return body.code === 'invalid_org_role';
  } catch {
    return false;
  }
}

/** True when a 401 says the login has no member row at this address. */
async function isNotAMemberAnswer(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { code?: unknown };
    return body.code === 'org_mismatch';
  } catch {
    return false;
  }
}

/**
 * At an org's own address the credential is the API's session cookie
 * and nothing else: no bearer, no NextAuth. `null` means this is not
 * such an address; 'none' means it is, and the visitor has no session.
 */
export async function customHostCookie(): Promise<{ cookie: string } | 'none' | null> {
  let incoming: Awaited<ReturnType<typeof requestHeaders>>;
  try {
    incoming = await requestHeaders();
  } catch {
    return null;
  }
  if (!isCustomHostRequest(incoming)) return null;
  const cookie = customSessionCookieHeader(incoming.get('cookie'));
  return cookie ? { cookie } : 'none';
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  // Per-call timing log behind the API_FETCH_TIMING flag. The slow
  // page-mount path on map items has 7+ sequential apiFetch awaits;
  // the log lets us split each call into "session" (NextAuth cookie
  // decrypt) vs "upstream" (portal-api round-trip) so we can tell
  // which hop owns the time when the page is slow.
  const trace = process.env.API_FETCH_TIMING === '1';
  const t0 = trace ? Date.now() : 0;

  const custom = await customHostCookie();
  const session =
    custom === null ? ((await getServerSession(authOptions)) as SessionWithToken | null) : null;
  const tSession = trace ? Date.now() : 0;
  // #195: a session whose Keycloak refresh failed still carries the
  // last access token it ever minted plus an error flag (set by
  // refreshAccessToken in lib/auth.ts). Forwarding that dead bearer
  // guarantees a 401 from portal-api, which surfaces to the user as
  // the route error boundary. Treat it exactly like having no
  // session: send the user through sign-in to mint a fresh token.
  //
  // Any session error counts (isSessionStale), the same rule the BFF
  // applies: an idle timeout leaves the old access token on the
  // session too, and forwarding it 401s into the error boundary.
  if (custom === 'none') redirect('/signin');
  if (custom === null && (!session?.accessToken || isSessionStale(session))) {
    // Redirect via the custom /signin so the user skips the
    // default provider picker (we have only one provider).
    redirect('/signin');
  }
  // Server-side fetch normalizes dot segments too, with the user's
  // bearer attached. See lib/api-path-guard.ts.
  assertSafeApiUrl(path);
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(custom !== null
        ? { cookie: custom.cookie }
        : { authorization: `Bearer ${session?.accessToken}` }),
      ...(await forwardedForHeader()),
      ...(init.headers ?? {}),
    },
    cache: 'no-store',
  });
  const tFetch = trace ? Date.now() : 0;
  if (custom !== null && res.status === 401) {
    // The session ended, or this address no longer accepts it.
    let refused = false;
    try {
      refused = isCustomSessionRefusal(await res.clone().json());
    } catch {
      refused = false;
    }
    if (refused) redirect('/signin');
  }
  if (res.status === 401 && (await isInvalidRoleAnswer(res))) {
    // Signed in, but the account's role is not one the portal knows.
    redirect('/account-role');
  }
  if (res.status === 401) {
    // The whole session is turned away: the provider is now required, the
    // account was turned off or deleted, or the organization is not
    // available. Say it in words instead of the generic error page.
    const refused = refusalPath(await res.clone().json().catch(() => null));
    if (refused !== null) redirect(refused);
  }
  if (res.status === 401 && (await isNotAMemberAnswer(res))) {
    // Signed in, but not a member of the organization at this address:
    // show the person the organizations they do belong to.
    redirect('/org-mismatch');
  }
  if (!res.ok) {
    // #254 phase 2: structured error so callers can distinguish auth
    // failures (401 / 403) from server errors. The field-catalog page
    // surfaces 401 as "your session expired" with a sign-in button
    // rather than the generic empty state, so a stale-cookie load
    // doesn't silently look like "no deployments". The message is the
    // server's sentence, not the raw JSON wrapper.
    const err = new Error(await apiErrorMessage(res, 'The server returned an error')) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  const json = (await res.json()) as T;
  if (trace) {
    const tDone = Date.now();
    // eslint-disable-next-line no-console
    console.log(
      `[apiFetch] ${path} ` +
        `session=${tSession - t0}ms upstream=${tFetch - tSession}ms ` +
        `body=${tDone - tFetch}ms total=${tDone - t0}ms`,
    );
  }
  return json;
}

/**
 * Server-side fetch against portal-api WITHOUT an auth header
 * (#307). Used by the viewer runtime when an anonymous visitor
 * opens a public-share link. Targets portal-api's /api/public/...
 * surface, which returns 404 on private items so existence never
 * leaks. Throws the same structured error apiFetch does on
 * non-2xx, with a `status` field callers can branch on.
 */
export async function publicApiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  assertSafeApiUrl(path);
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(await forwardedForHeader()),
      ...(init.headers ?? {}),
    },
    cache: 'no-store',
  });
  if (!res.ok) {
    const err = new Error(await apiErrorMessage(res, 'The server returned an error')) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

/**
 * Detect whether the caller has an active session. Lets viewer
 * pages decide between auth'd /api/items/:id (full visibility
 * resolution) and anonymous /api/public/items/:id (public-only).
 * Centralized here so the page doesn't have to know about the
 * NextAuth surface directly.
 */
export async function hasSession(): Promise<boolean> {
  const custom = await customHostCookie();
  if (custom === 'none') return false;
  if (custom !== null) {
    // Ask the API: a cookie alone does not say the session still lives.
    try {
      const res = await fetch(`${API_BASE}/api/users/me`, {
        headers: { cookie: custom.cookie, ...(await forwardedForHeader()) },
        cache: 'no-store',
      });
      return res.ok;
    } catch {
      return false;
    }
  }
  const session = (await getServerSession(authOptions)) as SessionWithToken | null;
  // A session with the refresh-failure flag is a dead session: its
  // access token can no longer be renewed and portal-api rejects
  // it. Reporting it as "signed in" made viewer pages take the
  // authenticated fetch path and crash to the error boundary for
  // returning visitors; reporting signed-out lets them fall back
  // to their anonymous /api/public fetch path, which is exactly
  // what an expired visitor should see.
  return Boolean(session?.accessToken && !session.error);
}
