// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n';
import {
  bookLocale,
  pageScaleLabel,
  ratioText,
  scaleBarLabel,
  scaleLabelText,
  serverSentence,
} from './map-book-text';

describe('map book text', () => {
  it('says the scale in the language of the book', () => {
    expect(scaleLabelText('imperial', 400, 'en')).toBe('1 inch = 400 ft');
    expect(scaleLabelText('imperial', 400, 'de')).toBe('1 Zoll = 400 ft');
    expect(scaleLabelText('imperial', 400, 'es')).toBe('1 pulgada = 400 pies');
    expect(scaleLabelText('metric', 50, 'fr')).toBe('1 cm = 50 m');
  });

  it('writes numbers with the separators of the language', () => {
    expect(ratioText(4800, 'en')).toBe('1:4,800');
    expect(ratioText(4800, 'de')).toBe('1:4.800');
  });

  it('adds the ratio, or shows only the ratio for a scale that is not on the list', () => {
    expect(pageScaleLabel('imperial', 400, 4800, 'en')).toBe('1 inch = 400 ft (1:4,800)');
    expect(pageScaleLabel('imperial', null, 5321, 'en')).toBe('1:5,321');
  });

  it('writes the scale bar with the unit word of the scale line', () => {
    expect(scaleBarLabel(2500, 'ft', 'en')).toBe('2,500 ft');
    expect(scaleBarLabel(2500, 'ft', 'de')).toBe('2.500 ft');
    expect(scaleBarLabel(2500, 'ft', 'es')).toContain('pies');
    expect(scaleBarLabel(2, 'km', 'pt-BR')).toBe('2 km');
  });

  it('falls back to English for a language the portal does not have', () => {
    expect(bookLocale('pt-BR')).toBe('pt-BR');
    expect(bookLocale('zh')).toBe('en');
    expect(bookLocale(undefined)).toBe('en');
  });

  describe('server sentences', () => {
    const say = (code: unknown, params: unknown, locale: 'en' | 'de' | 'pt-BR') =>
      serverSentence({ code, params }, 'English fallback', (k, p) => t(k, p, locale), locale);

    it('says a coded sentence in the language of the page, with its numbers', () => {
      expect(say('tooManyPages', { count: 1234, max: 1000 }, 'de')).toContain('1.234');
      expect(say('tooManyPages', { count: 1234, max: 1000 }, 'en')).toContain('1,234 pages');
    });

    it('names the part of the book', () => {
      expect(say('pageDraw', { part: 'map', n: 3 }, 'en')).toMatch(/^Page 3 could not be drawn/);
      expect(say('pageDraw', { part: 'cover' }, 'pt-BR')).toMatch(
        /^A capa não pôde ser desenhada/,
      );
    });

    it('keeps the English sentence for a code it does not know, or none', () => {
      expect(say('somethingNew', {}, 'de')).toBe('English fallback');
      expect(say(undefined, undefined, 'de')).toBe('English fallback');
    });
  });
});
