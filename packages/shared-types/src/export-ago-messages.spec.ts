// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  EXPORT_AGO_MESSAGES,
  exportAgoCodeForSentence,
  exportAgoMessage,
  exportAgoMessageText,
  fillExportAgoTemplate,
  rawExportAgoMessage,
  scopedExportAgoMessage,
} from './export-ago-messages';

describe('export messages (#958)', () => {
  it('keeps the code and values and writes the English sentence as a fallback', () => {
    const m = exportAgoMessage('valuesCut', { count: 3, field: 'grade' });
    expect(m).toEqual({
      code: 'valuesCut',
      params: { count: 3, field: 'grade' },
      text: '3 value(s) of "grade" were longer than the field width and were cut.',
    });
  });

  it('a message with no values has none stored', () => {
    expect(exportAgoMessage('skipUnchanged')).toEqual({ code: 'skipUnchanged', text: 'Already sent and unchanged.' });
  });

  it('puts the layer in front of the sentence and remembers it', () => {
    const m = scopedExportAgoMessage(exportAgoMessage('notCarriedLabels'), 'Hydrants');
    expect(m.text).toBe('Hydrants: Labels are not carried over.');
    expect(m.scope).toBe('Hydrants');
    expect(m.code).toBe('notCarriedLabels');
  });

  it('shows what ArcGIS said as written', () => {
    const m = rawExportAgoMessage('Token expired');
    expect(m).toEqual({ code: 'raw', text: 'Token expired' });
  });

  it('reads an old stored sentence as it is', () => {
    expect(exportAgoMessageText('Already sent and unchanged.')).toBe('Already sent and unchanged.');
    expect(exportAgoMessageText(exportAgoMessage('skipUnchanged'))).toBe('Already sent and unchanged.');
  });

  it('leaves a value that was not given where it stands', () => {
    expect(fillExportAgoTemplate('{a} and {b}', { a: 1 })).toBe('1 and {b}');
  });

  it('recognises the fixed sentences a job ends with, and only those', () => {
    expect(exportAgoCodeForSentence(EXPORT_AGO_MESSAGES.jobSignInExpired)).toBe('jobSignInExpired');
    expect(exportAgoCodeForSentence(EXPORT_AGO_MESSAGES.jobStale)).toBe('jobStale');
    expect(exportAgoCodeForSentence('ArcGIS network error: boom')).toBeNull();
    expect(exportAgoCodeForSentence(EXPORT_AGO_MESSAGES.skipUnchanged)).toBeNull();
  });

  it('writes every sentence in plain words with no stray braces', () => {
    for (const [code, text] of Object.entries(EXPORT_AGO_MESSAGES)) {
      expect(text.replace(/\{\w+\}/g, '')).not.toMatch(/[{}]/);
      expect(text.length).toBeGreaterThan(5);
      expect(`${code}: ${text}`).not.toMatch(/ — | -- /);
    }
  });
});
