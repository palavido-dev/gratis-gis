// SPDX-License-Identifier: AGPL-3.0-or-later

import { layerIsCollected } from './gps-accuracy-panel';

describe('layerIsCollected', () => {
  it('counts only a switch stored on for a collection that follows the map marks', () => {
    expect(layerIsCollected({ interactions: { editingEnabled: true } }, true)).toBe(true);
    expect(layerIsCollected({ interactions: { editingEnabled: false } }, true)).toBe(false);
    expect(layerIsCollected({ interactions: {} }, true)).toBe(false);
    expect(layerIsCollected({}, true)).toBe(false);
  });

  it('keeps an older collection\'s rule: only a switch stored off leaves a layer out', () => {
    expect(layerIsCollected({ interactions: { editingEnabled: true } }, false)).toBe(true);
    expect(layerIsCollected({ interactions: {} }, false)).toBe(true);
    expect(layerIsCollected({ interactions: { editingEnabled: false } }, false)).toBe(false);
  });
});
