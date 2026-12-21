// SPDX-License-Identifier: AGPL-3.0-or-later
import { layerDataHasRules, rulesSetBy, rulesSetByOnReassign, stampRulesSetBy } from './layer-rules-provenance.js';

const rule = { id: 'r', kind: 'calculate' };
const layer = (rules: unknown[], label = 'L') => ({ version: 3, layers: [{ id: 'a', label, rules }] });

describe('layer rules provenance', () => {
  it('credits the creator and drops a client-sent value', () => {
    const out = stampRulesSetBy({ editorId: 'a', prevData: null, nextData: { ...layer([rule]), rulesSetBy: 'x' } });
    expect(rulesSetBy(out)).toBe('a');
  });
  it('credits whoever changes the rules', () => {
    const prev = { ...layer([rule]), rulesSetBy: 'bob' };
    const out = stampRulesSetBy({ editorId: 'carol', prevData: prev, nextData: layer([rule, { id: 's', kind: 'calculate' }]) });
    expect(rulesSetBy(out)).toBe('carol');
  });
  it('keeps the author when someone saves an unrelated change', () => {
    const prev = { ...layer([rule]), rulesSetBy: 'bob' };
    const out = stampRulesSetBy({ editorId: 'alice', prevData: prev, nextData: layer([rule], 'Renamed') });
    expect(rulesSetBy(out)).toBe('bob');
  });
  it('credits an unrecorded layer to the previous owner on reassign, then keeps it through an unrelated owner save', () => {
    const reassigned = rulesSetByOnReassign(layer([rule]), 'bob');
    expect(rulesSetBy(reassigned)).toBe('bob');
    const out = stampRulesSetBy({ editorId: 'alice', prevData: reassigned, nextData: layer([rule], 'Renamed') });
    expect(rulesSetBy(out)).toBe('bob');
  });
  it('tells whether any layer has rules', () => {
    expect(layerDataHasRules(layer([rule]))).toBe(true);
    expect(layerDataHasRules(layer([]))).toBe(false);
  });
});
