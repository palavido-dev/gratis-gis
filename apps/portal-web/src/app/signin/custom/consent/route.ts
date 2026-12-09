// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextRequest, NextResponse } from 'next/server';

import { isCrossOriginMutation } from '@/lib/bff-guards';
import { freshCookieName, isCustomHostRequest } from '@/lib/custom-host';
import { resolveRouteSession } from '@/lib/session-roll';
import { isSessionStale } from '@/lib/session-state';
import { forwardAddressHeaders, requestOrigin } from '@/lib/tenant-host';

const API_BASE = process.env.PORTAL_API_URL ?? 'http://localhost:4000';
const STATE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * The Continue button of the consent page. Asks the API for the
 * one-time code with the person's own login (never from the custom
 * address) and sends the browser on to the address, which redeems it.
 * Only a form post from this very address is accepted.
 */
export async function POST(req: NextRequest) {
  if (isCustomHostRequest(req.headers)) return new NextResponse('Not found', { status: 404 });
  if (isCrossOriginMutation('POST', req.headers)) {
    return NextResponse.json({ message: 'Cross-origin request refused' }, { status: 403 });
  }
  const form = await req.formData().catch(() => null);
  const host = form?.get('host');
  const state = form?.get('state');
  if (typeof host !== 'string' || typeof state !== 'string' || !STATE_SHAPE.test(state)) {
    return new NextResponse('Bad request', { status: 400 });
  }
  const here = (path: string) => new URL(path, requestOrigin(req.headers) ?? req.nextUrl.origin);
  const wantsJson = (req.headers.get('accept') ?? '').includes('application/json');
  const signInAgain = `/signin?callbackUrl=${encodeURIComponent(
    `/signin/custom?host=${encodeURIComponent(host)}&state=${encodeURIComponent(state)}`,
  )}`;
  const retry = () =>
    wantsJson
      ? NextResponse.json({ message: 'failed' }, { status: 400 })
      : NextResponse.redirect(
          here(
            `/signin/custom?host=${encodeURIComponent(host)}&state=${encodeURIComponent(state)}&error=1`,
          ),
          303,
        );

  const { session } = await resolveRouteSession(req);
  if (!session?.accessToken || isSessionStale(session)) {
    return wantsJson
      ? NextResponse.json({ signin: signInAgain }, { status: 401 })
      : NextResponse.redirect(here(signInAgain), 303);
  }
  try {
    const res = await fetch(`${API_BASE}/api/custom-signin/consent`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.accessToken}`,
        ...forwardAddressHeaders(req.headers),
      },
      body: JSON.stringify({ host, state }),
    });
    if (!res.ok) return retry();
    const body = (await res.json()) as { redirect?: unknown };
    if (typeof body.redirect !== 'string') return retry();
    // The code goes only to the address the person agreed to.
    const target = new URL(body.redirect);
    if (target.host !== host || target.pathname !== '/api/custom-signin/finish') return retry();
    const out = wantsJson
      ? NextResponse.json({ redirect: target.toString() })
      : NextResponse.redirect(target, 303);
    const secure = (requestOrigin(req.headers) ?? req.nextUrl.origin).startsWith('https:');
    out.cookies.delete({ name: freshCookieName(secure), path: '/' });
    return out;
  } catch {
    return retry();
  }
}
