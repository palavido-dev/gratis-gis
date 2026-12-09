// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextRequest } from 'next/server';

import { GET } from '../app/signin/custom/begin/route';

const STATE = 'a'.repeat(43);

function req(qs: string, host = 'kittleandbirch.example.com') {
  return new NextRequest(`https://${host}/signin/custom/begin?${qs}`, {
    headers: { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' },
  });
}

describe('GET /signin/custom/begin', () => {
  it('notes the hand-off in a cookie and goes to sign-in with a way back', async () => {
    const res = await GET(req(`host=maps.example.org&state=${STATE}`));
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get('location')!);
    expect(to.pathname).toBe('/signin');
    expect(to.searchParams.get('callbackUrl')).toBe(
      `/signin/custom?host=maps.example.org&state=${STATE}`,
    );
    const cookie = res.cookies.get('gg_custom_fresh');
    expect(cookie?.value).toBe(STATE);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.path).toBe('/signin/custom');
  });
  it('refuses a malformed state or a missing host', async () => {
    expect((await GET(req('host=maps.example.org&state=short'))).status).toBe(400);
    expect((await GET(req(`state=${STATE}`))).status).toBe(400);
  });
});
