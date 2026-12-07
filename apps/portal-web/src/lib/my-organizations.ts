// SPDX-License-Identifier: AGPL-3.0-or-later
import { getServerSession } from 'next-auth';
import { authOptions, type SessionWithToken } from './auth';
import { forwardedForHeader } from './api';
import { isSessionStale } from './session-state';

export type MyOrganization = { slug: string; name: string; url: string | null };

/**
 * The organizations the signed-in person belongs to, read on the
 * server. Empty when nobody is signed in or the lookup fails: the
 * pages that show it have a plain answer for that. Never redirects,
 * so it can run on the pages a person is sent to when sign-in is not
 * enough.
 */
export async function fetchMyOrganizations(): Promise<MyOrganization[]> {
  const session = (await getServerSession(authOptions)) as SessionWithToken | null;
  if (!session?.accessToken || isSessionStale(session)) return [];
  const base = (process.env.PORTAL_API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/api/org-memberships`, {
      cache: 'no-store',
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        ...(await forwardedForHeader()),
      },
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { organizations?: MyOrganization[] };
    return Array.isArray(body.organizations) ? body.organizations : [];
  } catch {
    return [];
  }
}
