// SPDX-License-Identifier: AGPL-3.0-or-later
import { carryRulesPause, pauseRulesOnReassign, rulesPausedByReassign } from './layer-rules-pause.js';

describe('layer rules pause on reassign', () => {
  it('marks a reassigned layer and keeps the rest of its data', () => {
    const out = pauseRulesOnReassign({ version: 3, layers: [] });
    expect(rulesPausedByReassign(out)).toBe(true);
    expect(out.version).toBe(3);
  });
  it('keeps the pause when someone other than the owner saves', () => {
    const out = carryRulesPause({ ownerId: 'a', editorId: 'b', prevData: { rulesPausedByReassign: true }, nextData: { version: 3 } });
    expect(rulesPausedByReassign(out)).toBe(true);
  });
  it('lifts it when the owner saves', () => {
    const out = carryRulesPause({ ownerId: 'a', editorId: 'a', prevData: { rulesPausedByReassign: true }, nextData: { version: 3 } });
    expect(rulesPausedByReassign(out)).toBe(false);
  });
  it('ignores a flag a client sends', () => {
    const out = carryRulesPause({ ownerId: 'a', editorId: 'b', prevData: {}, nextData: { rulesPausedByReassign: true } });
    expect(rulesPausedByReassign(out)).toBe(false);
  });
});
