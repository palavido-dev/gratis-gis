// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FormSchema } from '@gratis-gis/form-schema';
import { renderToString } from 'react-dom/server';

import { FormRuntime } from './form-runtime';

const form = {
  id: 'f',
  schemaVersion: 1,
  title: 'Ranking',
  questions: [
    {
      id: 'rank',
      type: 'ranking',
      label: 'Order these',
      choices: [
        { value: 'a', label: 'Alpha' },
        { value: 'b', label: 'Beta' },
        { value: 'c', label: 'Gamma' },
      ],
    },
  ],
} as unknown as FormSchema;

describe('ranking buttons name the choice they act on', () => {
  const html = renderToString(
    <FormRuntime form={form} initial={{ rank: ['b', 'a'] }} onSubmit={async () => {}} />,
  );

  it('gives each move and remove button the label of its row', () => {
    for (const label of ['Beta', 'Alpha']) {
      expect(html).toContain(`aria-label="Move ${label} up in the ranking"`);
      expect(html).toContain(`aria-label="Move ${label} down in the ranking"`);
      expect(html).toContain(`aria-label="Remove ${label} from the ranking"`);
    }
  });

  it('names the choice on the add button and has a polite live region', () => {
    expect(html).toContain('aria-label="Add Gamma to the ranking"');
    expect(html).toMatch(/role="status" aria-live="polite"/);
  });

  it('no two buttons in the list share a name', () => {
    const names = [...html.matchAll(/aria-label="((?:Move|Remove|Add) [^"]+)"/g)].map((m) => m[1]);
    expect(new Set(names).size).toBe(names.length);
  });
});
