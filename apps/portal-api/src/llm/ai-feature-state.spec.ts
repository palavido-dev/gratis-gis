// SPDX-License-Identifier: AGPL-3.0-or-later
import { aiFeatureStates } from './ai-feature-state.js';

const byId = (rows: ReturnType<typeof aiFeatureStates>) =>
  Object.fromEntries(rows.map((r) => [r.id, r]));

describe('aiFeatureStates (#875)', () => {
  it('has everything on with a provider and no flags', () => {
    const s = byId(aiFeatureStates({ configured: true, buildReason: null }));
    expect(s.build).toEqual({ id: 'build', enabled: true, reason: null });
    expect(s.draft?.enabled).toBe(true);
    expect(s.ask?.enabled).toBe(true);
  });

  it('turns only build off for the env flag or public-testing default', () => {
    const env = byId(aiFeatureStates({ configured: true, buildReason: 'env' }));
    expect(env.build?.reason).toBe('env-flag');
    expect(env.draft?.enabled).toBe(true);
    const pt = byId(
      aiFeatureStates({ configured: true, buildReason: 'public-testing' }),
    );
    expect(pt.build?.reason).toBe('public-testing');
    expect(pt.ask?.enabled).toBe(true);
  });

  it('names the missing provider first, for every feature', () => {
    const s = byId(aiFeatureStates({ configured: false, buildReason: 'env' }));
    expect([s.build?.reason, s.draft?.reason, s.ask?.reason]).toEqual([
      'no-provider',
      'no-provider',
      'no-provider',
    ]);
  });

  it('reports a used-up daily cap on every feature', () => {
    const s = byId(
      aiFeatureStates({ configured: true, dailyCapReached: true, buildReason: null }),
    );
    expect([s.build?.reason, s.draft?.reason, s.ask?.reason]).toEqual([
      'daily-cap',
      'daily-cap',
      'daily-cap',
    ]);
  });
});
