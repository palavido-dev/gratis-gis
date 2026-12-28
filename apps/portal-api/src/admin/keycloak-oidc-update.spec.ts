// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { KeycloakAdminService } from './keycloak-admin.service.js';

describe('KeycloakAdminService.updateOidcProvider', () => {
  const row = {
    alias: 'microsoft',
    displayName: 'Microsoft',
    config: { clientId: 'c1', clientSecret: '**********', tokenUrl: 'https://x.example.com/t', authorizationUrl: 'https://x.example.com/a' },
  };

  function build() {
    const svc = new KeycloakAdminService({} as never, {} as never);
    const calls: Array<{ url: string; method: string; body?: string | undefined }> = [];
    (svc as never as { getAccessToken: () => Promise<string> }).getAccessToken = async () => 't';
    (svc as never as { adminUrl: (p: string) => string }).adminUrl = (p) => `http://kc${p}`;
    globalThis.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body as string | undefined });
      return new Response(init?.method === 'PUT' ? null : JSON.stringify(row), { status: init?.method === 'PUT' ? 204 : 200 });
    }) as never;
    return { svc, calls };
  }

  it('keeps the stored secret when only the name changes', async () => {
    const { svc, calls } = build();
    await svc.updateOidcProvider('microsoft', { displayName: 'Work' });
    const put = calls.find((c) => c.method === 'PUT');
    expect(JSON.parse(put!.body!).config.clientSecret).toBe('**********');
  });

  it('asks for the secret again when the client ID changes', async () => {
    const { svc, calls } = build();
    await expect(svc.updateOidcProvider('microsoft', { clientId: 'c2' })).rejects.toBeInstanceOf(BadRequestException);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('sends a new secret with a changed client ID', async () => {
    const { svc, calls } = build();
    await svc.updateOidcProvider('microsoft', { clientId: 'c2', clientSecret: 'fresh' });
    const body = JSON.parse(calls.find((c) => c.method === 'PUT')!.body!);
    expect(body.config).toMatchObject({ clientId: 'c2', clientSecret: 'fresh' });
  });
});
