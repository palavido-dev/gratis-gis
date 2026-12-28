// SPDX-License-Identifier: AGPL-3.0-or-later
import { UNTITLED_FORM_TITLES } from '@gratis-gis/form-schema';
import { startingFormTitle } from './form-title';
import { en } from './i18n/messages/en';
import { es } from './i18n/messages/es';
import { de } from './i18n/messages/de';
import { fr } from './i18n/messages/fr';
import { ptBR } from './i18n/messages/pt-BR';

const UNTITLED = 'Untitled form';

describe('startingFormTitle', () => {
  it('uses the item name for a form with no title of its own', () => {
    expect(startingFormTitle(undefined, 'Culvert inspection')).toBe('Culvert inspection');
    expect(startingFormTitle('', 'Culvert inspection')).toBe('Culvert inspection');
  });

  it('replaces the placeholder a form was saved with, in any language', () => {
    expect(startingFormTitle(UNTITLED, 'Culvert inspection')).toBe('Culvert inspection');
    expect(startingFormTitle('Formulario sin título', 'Culvert inspection')).toBe('Culvert inspection');
  });

  it('keeps a title somebody wrote on the form, even when it differs from the item name', () => {
    expect(startingFormTitle('Culvert check (v2)', 'Culvert inspection')).toBe('Culvert check (v2)');
  });

  it('falls back to the placeholder only when the item has no name either', () => {
    expect(startingFormTitle(undefined, '')).toBe(UNTITLED);
    expect(startingFormTitle(UNTITLED, '  ')).toBe(UNTITLED);
  });
});

describe('the placeholder list', () => {
  it('holds the placeholder of every language the designer offers', () => {
    for (const messages of [en, es, de, fr, ptBR] as unknown as Array<{ formDesigner: { shell: { untitledDefault: string; untitledPlaceholder: string } } }>) {
      expect(UNTITLED_FORM_TITLES).toContain(messages.formDesigner.shell.untitledDefault);
      expect(UNTITLED_FORM_TITLES).toContain(messages.formDesigner.shell.untitledPlaceholder);
    }
  });
});
