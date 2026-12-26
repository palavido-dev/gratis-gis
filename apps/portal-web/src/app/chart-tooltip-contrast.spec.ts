// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Recharts paints each tooltip row in the series colour with an inline
// style, which read about 3.4:1 on the dark card (#1550). The stylesheet has
// to override it with the card's ink.
describe('chart tooltip text colour', () => {
  const css = readFileSync(join(__dirname, 'globals.css'), 'utf8');

  it('takes the card ink for the item name, separator, value and unit', () => {
    for (const part of ['item', 'item-name', 'item-separator', 'item-value', 'item-unit']) {
      const rule = new RegExp(
        `\\.recharts-default-tooltip \\.recharts-tooltip-${part}[,\\s{][^}]*color: hsl\\(var\\(--surface-1-ink\\)\\) !important`,
        's',
      );
      expect(css).toMatch(rule);
    }
  });
});
