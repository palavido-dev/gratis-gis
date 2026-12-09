// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextRequest, NextResponse } from 'next/server';

import { isCrossOriginMutation } from '@/lib/bff-guards';
import { freshCookieName, freshCookieValue, isCustomHostRequest } from '@/lib/custom-host';
import { requestOrigin } from '@/lib/tenant-host';

const STATE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * The button on the consent page for a person who is not signed in. It
 * is a form post from this very address, so only a click on this page
 * gets here (a link or a form on another site cannot, and a plain GET
 * does nothing). It notes, in a host-only cookie, that this person chose
 * to sign in for this hand-off, then goes to the sign-in page. Coming
 * back, the consent page goes ahead on its own, because they have just
 * entered their credentials for it. A person who was already signed in,
 * or who follows a link someone else made up, has no such cookie and is
 * asked.
 */
export async function POST(req: NextRequest) {
  if (isCustomHostRequest(req.headers)) return new NextResponse('Not found', { status: 404 });
  if (isCrossOriginMutation('POST', req.headers)) {
    return NextResponse.json({ message: 'Cross-origin request refused' }, { status: 403 });
  }
  const form = await req.formData().catch(() => null);
  const host = form?.get('host');
  const state = form?.get('state');
  if (
    typeof host !== 'string' ||
    !host ||
    host.length > 300 ||
    typeof state !== 'string' ||
    !STATE_SHAPE.test(state)
  ) {
    return new NextResponse('Bad request', { status: 400 });
  }
  const origin = requestOrigin(req.headers) ?? req.nextUrl.origin;
  const secure = origin.startsWith('https:');
  const back = `/signin/custom?host=${encodeURIComponent(host)}&state=${encodeURIComponent(state)}`;
  const res = NextResponse.redirect(
    new URL(`/signin?callbackUrl=${encodeURIComponent(back)}`, origin),
    303,
  );
  res.cookies.set(freshCookieName(secure), freshCookieValue(host, state), {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: 600,
  });
  res.headers.set('Cache-Control', 'no-store');
  return res;
}
