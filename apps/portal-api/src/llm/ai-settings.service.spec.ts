// SPDX-License-Identifier: AGPL-3.0-or-later
import { clampDailyCalls, effectiveCap, toolsAvailable, turnBudgets, DEFAULT_ASSISTANT_SETTINGS } from './ai-settings.service.js';

describe('assistant settings helpers', () => {
  it('holds the org cap under the server value, and 0 on the server side is unlimited', () => {
    expect(effectiveCap(0, null)).toBe(0);
    expect(effectiveCap(0, 40)).toBe(40);
    expect(effectiveCap(100, null)).toBe(100);
    expect(effectiveCap(100, 40)).toBe(40);
    expect(effectiveCap(100, 400)).toBe(100);
  });
  it('clamps a daily cap to something sensible', () => {
    expect(clampDailyCalls(0)).toBe(1);
    expect(clampDailyCalls(12.9)).toBe(12);
    expect(clampDailyCalls(9e9)).toBe(1_000_000);
  });
  it('local models get tools only when the admin says so, and a smaller turn budget', () => {
    expect(toolsAvailable('openai-compatible', DEFAULT_ASSISTANT_SETTINGS)).toBe(false);
    expect(toolsAvailable('openai-compatible', { ...DEFAULT_ASSISTANT_SETTINGS, toolsSupported: true })).toBe(true);
    expect(toolsAvailable('anthropic', DEFAULT_ASSISTANT_SETTINGS)).toBe(true);
    expect(toolsAvailable('openai', { ...DEFAULT_ASSISTANT_SETTINGS, toolsSupported: false })).toBe(false);
    expect(turnBudgets('anthropic', DEFAULT_ASSISTANT_SETTINGS)).toEqual({ perResultChars: 16000, perTurnChars: 60000 });
    const local = turnBudgets('openai-compatible', DEFAULT_ASSISTANT_SETTINGS);
    expect(local.perResultChars).toBeLessThan(16000);
    expect(local.perTurnChars).toBeLessThan(60000);
  });
});
