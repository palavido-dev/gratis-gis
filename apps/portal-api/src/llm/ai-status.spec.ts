// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { AiConfigService } from './ai-config.service.js';
import type { AiProviderClient } from './ai-provider.client.js';
import type { AiQuotaService } from './ai-quota.service.js';
import { AiDraftService } from './ai-draft.service.js';
import type { ItemsService } from '../items/items.service.js';

function user(orgRole: AuthUser['orgRole']): AuthUser {
  return {
    id: 'user-1',
    orgId: '11111111-1111-4111-8111-111111111111',
    orgSlug: 'acme',
    username: 'ada',
    email: 'ada@example.com',
    orgRole,
    groupIds: [],
    capabilities: new Set(),
  };
}

describe('AiDraftService.status build notice (#875)', () => {
  const saved = process.env.PORTAL_AI_DISABLE_BUILD;
  const savedLock = process.env.PORTAL_LOCK_ADMIN_TIER;
  afterEach(() => {
    if (saved === undefined) delete process.env.PORTAL_AI_DISABLE_BUILD;
    else process.env.PORTAL_AI_DISABLE_BUILD = saved;
    if (savedLock === undefined) delete process.env.PORTAL_LOCK_ADMIN_TIER;
    else process.env.PORTAL_LOCK_ADMIN_TIER = savedLock;
  });

  function service() {
    return new AiDraftService(
      {} as ItemsService,
      { loadUsable: async () => ({ provider: 'openai' }) } as unknown as AiConfigService,
      {} as AiProviderClient,
      { snapshot: async () => ({}) } as unknown as AiQuotaService,
    );
  }

  it('tells any signed-in user that build is off, and only an admin why', async () => {
    process.env.PORTAL_AI_DISABLE_BUILD = '1';
    const member = await service().status(user('contributor'));
    expect(member.buildDisabled).toBe(true);
    expect(member).not.toHaveProperty('buildDisabledReason');
    expect(member).not.toHaveProperty('provider');

    const admin = await service().status(user('admin'));
    expect(admin.buildDisabledReason).toBe('env');
  });

  it('names the public-testing default for an admin', async () => {
    delete process.env.PORTAL_AI_DISABLE_BUILD;
    process.env.PORTAL_LOCK_ADMIN_TIER = 'true';
    const admin = await service().status(user('admin'));
    expect(admin.buildDisabledReason).toBe('public-testing');
  });

  it('says nothing when build is allowed', async () => {
    process.env.PORTAL_AI_DISABLE_BUILD = '0';
    const admin = await service().status(user('admin'));
    expect(admin.buildDisabled).toBe(false);
    expect(admin).not.toHaveProperty('buildDisabledReason');
  });
});
