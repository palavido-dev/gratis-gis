// SPDX-License-Identifier: AGPL-3.0-or-later
import { de } from './messages/de';
import { en } from './messages/en';
import { es } from './messages/es';
import { fr } from './messages/fr';
import { ptBR } from './messages/pt-BR';

type Tree = { [k: string]: string | Tree };

function flat(tree: Tree, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(tree)) {
    if (typeof v === 'string') out[prefix + k] = v;
    else flat(v, `${prefix}${k}.`, out);
  }
  return out;
}

const placeholders = (s: string) => Array.from(s.matchAll(/\{(\w+)/g), (m) => m[1]!).sort();
const srv = (m: unknown) => flat((m as { mapBook: { srv: Tree } }).mapBook.srv);

describe('map book server sentences in every language', () => {
  const base = srv(en);
  for (const [name, catalog] of Object.entries({ de, es, fr, 'pt-BR': ptBR })) {
    it(`${name} has every sentence, with the same placeholders`, () => {
      const other = srv(catalog);
      expect(Object.keys(other).sort()).toEqual(Object.keys(base).sort());
      for (const [key, text] of Object.entries(base)) {
        expect([key, placeholders(other[key]!)]).toEqual([key, placeholders(text)]);
      }
    });
  }
});
