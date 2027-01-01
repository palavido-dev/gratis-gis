// SPDX-License-Identifier: AGPL-3.0-or-later
import { assertRenderSafeData } from './items.service.js';

const layer = (popup: unknown) => ({ id: 'a', popup });
const map = (...layers: unknown[]) => ({ layers });
const panel = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  mode: 'panel',
  fields: [],
  titleTemplate: '{{name}}',
  bodyTemplate: '',
  panel: { headerPhoto: 'first', keyFacts: [{ field: 'acres', decimals: 2 }], tabs: [], ...over },
});

describe('saving a map with a feature panel layout', () => {
  it('accepts a good one and maps with no panel at all', () => {
    expect(() => assertRenderSafeData('map', map(layer(panel())))).not.toThrow();
    expect(() => assertRenderSafeData('map', map(layer({ enabled: true, mode: 'all', fields: [] })))).not.toThrow();
    expect(() => assertRenderSafeData('map', map({ id: 'b' }))).not.toThrow();
  });
  it('refuses more than three key facts, more than four tabs, an unknown photo choice and bad decimals', () => {
    const bad = [
      panel({ keyFacts: [1, 2, 3, 4].map((n) => ({ field: `f${n}` })) }),
      panel({ tabs: [1, 2, 3, 4, 5].map((n) => ({ id: `t${n}`, label: 'x', fields: [] })) }),
      panel({ headerPhoto: 'latest' }),
      panel({ keyFacts: [{ field: 'a', decimals: 21 }] }),
    ];
    for (const p of bad) {
      expect(() => assertRenderSafeData('map', map(layer(p)))).toThrow(/Invalid feature panel settings/);
    }
  });
  it('names the layer and the setting', () => {
    expect(() => assertRenderSafeData('map', map(layer(panel()), layer(panel({ headerPhoto: 'x' }))))).toThrow(/layers\[1\]\.popup\.panel\.headerPhoto/);
  });
  it('only checks maps', () => {
    expect(() => assertRenderSafeData('web_app', map(layer(panel({ headerPhoto: 'x' }))))).not.toThrow();
  });
});
