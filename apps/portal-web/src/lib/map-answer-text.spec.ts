// SPDX-License-Identifier: AGPL-3.0-or-later
import { mapAnswerText, mapPhraseLabels } from './map-answer-text';

const square = { type: 'Polygon', coordinates: [[[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]]] };

describe('mapAnswerText', () => {
  const orig = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setLang = (lang: string) =>
    Object.defineProperty(globalThis, 'navigator', { value: { languages: [lang], language: lang }, configurable: true });
  afterEach(() => {
    if (orig) Object.defineProperty(globalThis, 'navigator', orig);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });
  const line = { type: 'LineString', coordinates: [[0, 0], [0, 0.1]] };

  it('follows the browser region, not the portal language', () => {
    setLang('en-GB');
    expect(mapAnswerText(line, 'geotrace', 'en')).toBe('Path, 2 points, 11.12 km');
    setLang('en-US');
    expect(mapAnswerText(line, 'geotrace', 'en')).toBe('Path, 2 points, 6.91 mi');
  });

  it('speaks the portal language with its digits', () => {
    setLang('de-DE');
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
