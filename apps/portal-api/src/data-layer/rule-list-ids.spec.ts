// SPDX-License-Identifier: AGPL-3.0-or-later
import { DataLayerFeaturesService } from './features.service.js';

const rule = (id: string, source: string) => ({
  id,
  kind: 'calculate',
  field: 'common',
  trigger: 'both',
  expression: `lookup(layer('${source}'), 'code', {{species}}, 'common_name')`,
});

function ids(rules: unknown[], sources: unknown[]) {
  const self = {
    loadLayerSchema: async () => ({ rules }),
    loadRuleSources: async () => sources,
  };
  return (DataLayerFeaturesService.prototype as never as Record<string, (this: unknown, ...a: unknown[]) => Promise<Record<string, string | null>>>)[
    'ruleListIds'
  ]!.call(self, 'I', 'L');
}

describe('ruleListIds', () => {
  it('names the pick list the server resolved to', async () => {
    const out = await ids([rule('a', 'Species')], [{ name: 'Species', fields: [], rows: [], itemId: 'P1' }]);
    expect(out).toEqual({ Species: 'P1' });
  });
  it('gives null for a layer source and for a name that resolved to nothing', async () => {
    const out = await ids(
      [rule('a', 'Parks'), rule('b', 'Missing')],
      [{ name: 'Parks', fields: [], rows: [], features: [], itemId: 'X' }],
    );
    expect(out).toEqual({ Parks: null, Missing: null });
  });
});
