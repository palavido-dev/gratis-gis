// SPDX-License-Identifier: AGPL-3.0-or-later
import { importXlsForm, type XlsFormWorkbook } from '@gratis-gis/form-schema';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

import { LogicReviewPanel } from './logic-review-panel';

const book = {
  survey: [{ type: 'text', name: 'code', label: 'Code', relevant: "pulldata('t', 'c', 'k', 'x') = 'y'" }],
  choices: [],
  settings: [],
} as unknown as XlsFormWorkbook;

describe('LogicReviewPanel', () => {
  it('shows a banner with the count for an imported form that lost logic', () => {
    const { schema } = importXlsForm(book, { itemId: 'f' });
    const html = renderToString(createElement(LogicReviewPanel, { form: schema, onChange: () => {}, onSelect: () => {} }));
    expect(html).toContain('role="status"');
    expect(html).toMatch(/1 piece of imported logic did not carry over/);
  });

  it('renders nothing for a form with no unresolved logic', () => {
    const html = renderToString(
      createElement(LogicReviewPanel, {
        form: { schemaVersion: 1, id: 'f', title: 'T', questions: [{ id: 'a', type: 'text', label: 'A' }] } as never,
        onChange: () => {},
        onSelect: () => {},
      }),
    );
    expect(html).toBe('');
  });
});
