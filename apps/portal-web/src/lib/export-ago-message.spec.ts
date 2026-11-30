// SPDX-License-Identifier: AGPL-3.0-or-later
import { en } from './i18n/messages/en';
import { de } from './i18n/messages/de';
import { es } from './i18n/messages/es';
import { fr } from './i18n/messages/fr';
import { ptBR } from './i18n/messages/pt-BR';
import { t } from './i18n';
import { formatExportAgoMessage, formatExportAgoItemType } from './export-ago-message';

function leaves(node: unknown, prefix: string, out: Map<string, string>) {
  if (typeof node === 'string') {
    out.set(prefix, node);
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      leaves(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
}

describe('adminExportAgo msg catalogs (#958)', () => {
  const enLeaves = new Map<string, string>();
  leaves(en.adminExportAgo, 'adminExportAgo', enLeaves);
  const msgKeys = [...enLeaves.keys()].filter(
    (k) => k.startsWith('adminExportAgo.msg.') || k.startsWith('adminExportAgo.itemType.'),
  );
  const catalogs: Array<[string, unknown]> = [
    ['de', de.adminExportAgo],
    ['es', es.adminExportAgo],
    ['fr', fr.adminExportAgo],
    ['pt-BR', ptBR.adminExportAgo],
  ];

  it('English defines the msg and itemType keys', () => {
    expect(msgKeys.length).toBeGreaterThan(40);
  });

  for (const [name, cat] of catalogs) {
    it(`${name} defines every msg and itemType key`, () => {
      const own = new Map<string, string>();
      leaves(cat, 'adminExportAgo', own);
      expect(msgKeys.filter((k) => !own.has(k))).toEqual([]);
    });
  }

  it('formatExportAgoMessage translates and falls back', () => {
    const trDe = (key: string, params?: Record<string, string | number>) => t(key, params, 'de');
    expect(
      formatExportAgoMessage(trDe, {
        code: 'notSent.mapsLater',
        text: 'Maps are sent in a later step.',
      }),
    ).toMatch(/Karten/);
    expect(formatExportAgoItemType(trDe, 'tile_layer')).toBe('Kachel-Layer');
    expect(formatExportAgoMessage(trDe, 'Old English only')).toBe('Old English only');
    expect(
      formatExportAgoMessage(trDe, {
        code: 'convert.multiSelect',
        text: 'Hydrants: Field "tags" holds several choices; they are sent as one comma separated text.',
        params: { scope: 'Hydrants', name: 'tags' },
      }),
    ).toMatch(/^Hydrants: /);
  });
});
