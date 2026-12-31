// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAppTemplate } from './app-templates';

describe('KPI Dashboard starter', () => {
  const seed = getAppTemplate('kpi-dashboard').seed();
  const indicators = seed.pages[0]!.widgets.filter((w) => w.kind === 'indicator');

  it('starts with one real count and three measures left to choose', () => {
    expect(indicators).toHaveLength(4);
    const cfgs = indicators.map((w) => w.config as { aggregate: string; valueField?: string });
    expect(cfgs[0]!.aggregate).toBe('count');
    for (const c of cfgs.slice(1)) {
      expect(c.aggregate).toBe('sum');
      expect(c.valueField).toBe('');
    }
  });

  it('does not repeat the same caption', () => {
    const labels = indicators.map((w) => (w.config as { label?: string }).label);
    expect(labels.every((l) => l === undefined)).toBe(true);
  });
});
