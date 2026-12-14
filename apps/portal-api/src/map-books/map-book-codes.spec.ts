// SPDX-License-Identifier: AGPL-3.0-or-later
import { codedBody, decodeCoded, encodeCoded } from './map-book-codes.js';

describe('map book coded sentences', () => {
  it('keeps plain English untouched', () => {
    expect(encodeCoded('It broke.')).toBe('It broke.');
    expect(decodeCoded('It broke.')).toEqual({ english: 'It broke.' });
    expect(decodeCoded(null)).toEqual({ english: null });
  });

  it('round-trips a code with its numbers and the English sentence', () => {
    const text = encodeCoded('Page 3 could not be drawn.', {
      code: 'pageDraw',
      params: { part: 'map', n: 3 },
    });
    expect(decodeCoded(text)).toEqual({
      english: 'Page 3 could not be drawn.',
      coded: { code: 'pageDraw', params: { part: 'map', n: 3 } },
    });
  });

  it('survives an English sentence that holds the separator', () => {
    const text = encodeCoded('a\u0001b', { code: 'x' });
    expect(decodeCoded(text).english).toBe('a\u0001b');
  });

  it('puts the code in an HTTP body next to the English message', () => {
    expect(codedBody(400, 'Too much.', { code: 'tooMuchPreview' })).toEqual({
      statusCode: 400,
      message: 'Too much.',
      error: 'Bad Request',
      code: 'tooMuchPreview',
      params: {},
    });
  });
});
