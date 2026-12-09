// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextRequest, NextResponse } from 'next/server';

import { isCustomHostRequest } from '@/lib/custom-host';
import { requestOrigin } from '@/lib/tenant-host';

const STATE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** Cookie that says: this person was sent to sign in by this hand-off. */
export const FRESH_COOKIE = 'gg_custom_fresh';

/**
 * Where the consent page sends a person who is not signed in yet. It
 * notes, in a cookie only this address can set, that they are about to
 * sign in for this very hand-off, then goes to the sign-in page. Coming
 * back, they have just entered their credentials for it, so the
 * consent page need not ask again. A link opened by a person who was
 * already signed in has no such cookie and still asks.
 */
export async function GET(req: NextRequest) {
  if (isCustomHostRequest(req.headers)) return new NextResponse('Not found', { status: 404 });
  const host = req.nextUrl.searchParams.get('host') ?? '';
  const state = req.nextUrl.searchParams.get('state') ?? '';
  if (!host || host.length > 300 || !STATE_SHAPE.test(state)) {
    return new NextResponse('Bad request', { status: 400 });
  }
  const origin = requestOrigin(req.headers) ?? req.nextUrl.origin;
  const back = `/signin/custom?host=${encodeURIComponent(host)}&state=${encodeURIComponent(state)}`;
  const res = NextResponse.redirect(
    new URL(`/signin?callbackUrl=${encodeURIComponent(back)}`, origin),
    303,
  );
  res.cookies.set(FRESH_COOKIE, state, {
    httpOnly: true,
    secure: origin.startsWith('https:'),
    sameSite: 'lax',
    path: '/signin/custom',
    maxAge: 600,
  });
  res.headers.set('Cache-Control', 'no-store');
  return res;
}
