// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextRequest, NextResponse } from 'next/server';
import NextAuth from 'next-auth';
import { authOptionsForHost, sessionWithoutAccessToken } from '@/lib/auth';
import { hostSlugOf } from '@/lib/tenant-host';
import { decideSignInOrigin } from '@/lib/auth-origin';
import { isCustomHostRequest } from '@/lib/custom-host';
import { currentCookieNaming } from '@/lib/tenant-host';
import { isUsableCallback } from '@/lib/callback-url';

type RouteContext = { params: Promise<{ nextauth: string[] }> };

/**
 * NextAuth's session endpoint is what the browser reads. The access
 * token stays in the encrypted JWT cookie for getServerSession. It
 * is removed from this JSON response so page script cannot read it.
 */
function blockOtherSignInHost(req: NextRequest): NextResponse | null {
  const path = req.nextUrl.pathname;
  if (!path.includes('/signin') && !path.includes('/callback')) return null;
  const decision = decideSignInOrigin(
    req.headers.get('x-forwarded-host') ?? req.headers.get('host'),
  );
  if (decision.allowed) return null;
  const url = req.nextUrl.clone();
  url.pathname = '/signin';
  url.search = '';
  return NextResponse.redirect(url);
}

/**
 * NextAuth answers 500 when `callbackUrl`, in the query or in its cookie,
 * is not a path or an http(s) address. Replace such a value with the home
 * page before NextAuth looks, so a bad link signs in normally. Whether a
 * usable address belongs to this site is left to NextAuth, which knows the
 * right base on every install. A bad cookie is cleared with a redirect to
 * the same path (NextAuth reads cookies itself, so the request cannot be
 * edited); the address is relative so it never carries the internal scheme
 * or host.
 */
function withSafeCallback(req: NextRequest): NextRequest | NextResponse {
  const naming = currentCookieNaming();
  const cookie = req.cookies.get(naming.callbackUrlName)?.value;
  if (req.method === 'GET' && cookie !== undefined && !isUsableCallback(cookie)) {
    const res = new NextResponse(null, {
      status: 303,
      headers: { Location: `${req.nextUrl.pathname}${req.nextUrl.search}` },
    });
    res.cookies.set(naming.callbackUrlName, '', {
      path: '/',
      maxAge: 0,
      sameSite: 'lax',
      secure: naming.useSecureCookies,
    });
    return res;
  }
  const param = req.nextUrl.searchParams.get('callbackUrl');
  if (param !== null && !isUsableCallback(param)) {
    const url = new URL(req.nextUrl);
    url.searchParams.set('callbackUrl', '/');
    return new NextRequest(url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      duplex: 'half',
    } as unknown as ConstructorParameters<typeof NextRequest>[1]);
  }
  return req;
}

async function handle(req: NextRequest, context: RouteContext): Promise<Response> {
  // An org's own address never runs NextAuth: its only session is the API's.
  if (isCustomHostRequest(req.headers)) return new NextResponse('Not found', { status: 404 });
  const blocked = blockOtherSignInHost(req);
  if (blocked) return blocked;
  // Built per request: routed by address, the options carry the
  // address's org (see authOptionsForHost). Otherwise the same options.
  const handler = NextAuth(authOptionsForHost(hostSlugOf(req.headers)));
  const safe = withSafeCallback(req);
  if (safe instanceof NextResponse) return safe;
  const res = await handler(safe, context);
  if (!req.nextUrl.pathname.endsWith('/session')) return res;
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('json')) return res;
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    return new NextResponse(text, { status: res.status, headers: res.headers });
  }
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  return NextResponse.json(sessionWithoutAccessToken(body), {
    status: res.status,
    headers,
  });
}

export { handle as GET, handle as POST };
