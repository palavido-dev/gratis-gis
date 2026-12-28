// SPDX-License-Identifier: AGPL-3.0-or-later
import { mapAnswerText, mapPhraseLabels } from './map-answer-text';

const square = { type: 'Polygon', coordinates: [[[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]]] };

describe('mapAnswerText', () => {
  it('speaks the portal language with its digits, and metric where the locale is not American', () => {
    expect(mapAnswerText(square, 'geoshape', 'de')).toBe('Fläche, 4 Ecken, 1,24 ha');
    expect(mapAnswerText(square, 'geoshape', 'fr')).toBe('Zone, 4 sommets, 1,24 ha');
    expect(mapAnswerText({ waypoints: [[0, 0], [1, 1]] }, 'route', 'pt-BR')).toBe('Rota, 2 paradas');
    expect(mapAnswerText({ itemId: 'i', layerKey: 'l', featureId: 'f', unavailable: true }, 'pick-feature', 'es')).toBe(
      'Elemento (no disponible)',
    );
  });

  it('has every phrase in every language', () => {
    for (const locale of ['en', 'de', 'es', 'fr', 'pt-BR'] as const) {
      for (const [k, v] of Object.entries(mapPhraseLabels(locale))) {
        expect(v).not.toMatch(/^mapAnswer\./);
        if (k === 'path' || k === 'area') expect(v).toContain('{size}');
      }
    }
  });
});
