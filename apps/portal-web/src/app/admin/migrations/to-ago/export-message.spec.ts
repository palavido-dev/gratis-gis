// SPDX-License-Identifier: AGPL-3.0-or-later
import { exportAgoMessage, scopedExportAgoMessage, EXPORT_AGO_MESSAGES, rawExportAgoMessage } from '@gratis-gis/shared-types';

import { t as translate } from '@/lib/i18n';
import type { SupportedLocale } from '@/lib/i18n/locales';

import { exportMessageText, jobErrorText, messageOf, messagesOf } from './export-message';

const inLocale = (locale: SupportedLocale) => (key: string, params?: Record<string, string | number>) => translate(key, params, locale);

describe('export messages on the page (#958)', () => {
  it('translates the category a missing privilege is about', () => {
    const m = exportAgoMessage('privilegeMissing', { user: 'ana', privilege: 'portal:user:createItem', what: 'web maps', category: 'web_maps' });
    expect(exportMessageText(inLocale('en'), m)).toContain('which sending web maps needs');
    expect(exportMessageText(inLocale('de'), m)).toBe(
      'Dem ArcGIS-Benutzer "ana" fehlt die Berechtigung portal:user:createItem, die für das Senden von Webkarten nötig ist. Bitten Sie eine ArcGIS-Administration um eine Rolle, die sie enthält.',
    );
    expect(exportMessageText(inLocale('fr'), m)).toContain('envoyer les cartes web');
    expect(exportMessageText(inLocale('es'), m)).toContain('enviar los mapas web');
    expect(exportMessageText(inLocale('pt-BR'), m)).toContain('enviar os mapas web');
  });

  it('reads the structured messages the server sends beside the English text, else the text itself', () => {
    const msg = exportAgoMessage('skipUnchanged');
    expect(messagesOf({ notes: ['Already sent and unchanged.'], notesMessages: [msg] }, 'notes')).toEqual([msg]);
    expect(messagesOf({ notes: ['Old sentence.'] }, 'notes')).toEqual(['Old sentence.']);
    expect(messagesOf({}, 'notes')).toEqual([]);
    expect(messageOf({ reason: 'Already sent and unchanged.', reasonMessage: msg }, 'reason')).toEqual(msg);
    expect(messageOf({ reason: 'Old sentence.' }, 'reason')).toBe('Old sentence.');
  });

  it('translates a stored code with its values', () => {
    const m = exportAgoMessage('valuesCut', { count: 3, field: 'grade' });
    expect(exportMessageText(inLocale('en'), m)).toBe('3 value(s) of "grade" were longer than the field width and were cut.');
    expect(exportMessageText(inLocale('de'), m)).toBe('3 Wert(e) von "grade" waren länger als die Feldbreite und wurden gekürzt.');
    expect(exportMessageText(inLocale('es'), m)).toContain('"grade"');
    expect(exportMessageText(inLocale('fr'), m)).toContain('« grade »');
    expect(exportMessageText(inLocale('pt-BR'), m)).toContain('"grade"');
  });

  it('puts the layer in front of the translated sentence', () => {
    const m = scopedExportAgoMessage(exportAgoMessage('notCarriedLabels'), 'Hydrants');
    expect(exportMessageText(inLocale('de'), m)).toBe('Hydrants: Beschriftungen werden nicht übernommen.');
  });

  it('shows an old English sentence and what ArcGIS said as written', () => {
    expect(exportMessageText(inLocale('de'), 'Already sent and unchanged.')).toBe('Already sent and unchanged.');
    expect(exportMessageText(inLocale('de'), rawExportAgoMessage('Token expired'))).toBe('Token expired');
  });

  it('falls back to the stored sentence for a code this page does not know', () => {
    const unknown = { code: 'madeUpLater', text: 'Something new.' } as unknown as Parameters<typeof exportMessageText>[1];
    expect(exportMessageText(inLocale('de'), unknown)).toBe('Something new.');
  });

  it('translates the fixed sentences a job ends with, and shows other text as written', () => {
    expect(jobErrorText(inLocale('de'), EXPORT_AGO_MESSAGES.jobSignInExpired)).toBe('Die ArcGIS-Anmeldung ist abgelaufen. Melden Sie sich erneut an.');
    expect(jobErrorText(inLocale('de'), 'ArcGIS network error: boom')).toBe('ArcGIS network error: boom');
  });

  it('every language keeps the same values in every sentence', () => {
    const locales: SupportedLocale[] = ['de', 'es', 'fr', 'pt-BR'];
    const values = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join(',');
    for (const [code, english] of Object.entries(EXPORT_AGO_MESSAGES)) {
      for (const locale of locales) {
        const text = translate(`adminExportAgo.msg.${code}`, undefined, locale);
        expect({ locale, code, values: values(text) }).toEqual({ locale, code, values: values(english) });
      }
    }
  });
});
