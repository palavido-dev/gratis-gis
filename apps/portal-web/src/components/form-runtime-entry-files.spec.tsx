// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyCalculations, pruneHidden, type FormSchema, type Response } from '@gratis-gis/form-schema';
import { renderToString } from 'react-dom/server';

import { FormRuntime } from './form-runtime';

// The record a phone sends for a new record with photos in the entries of a repeating group: the same shape the Android
// and iPhone drain tests check what they send against. See the fixture's own note.
const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../../fixtures/entry-files-record.json'), 'utf8'),
) as { form: FormSchema; properties: Response };

const second = '/api/portal/storage/attachments/fixture-second';
const third = '/api/portal/storage/attachments/fixture-third';

/** The markup of one question's block: from its marker to the next question's marker. */
function block(html: string, id: string): string {
  const start = html.indexOf(`data-question-id="${id}"`);
  if (start < 0) return '';
  const next = html.indexOf('data-question-id="', start + 10);
  return html.slice(start, next < 0 ? undefined : next);
}

function render(readOnly: boolean): string {
  return renderToString(
    <FormRuntime form={fixture.form} initial={fixture.properties} readOnly={readOnly} onSubmit={async () => {}} />,
  );
}

describe.each([
  ['viewing the record', true],
  ['editing the record', false],
])('%s', (_name, readOnly) => {
  it("shows each entry's photo in its own entry and nowhere else", () => {
    const html = render(readOnly);
    const one = block(html, 'visits[0].photo');
    const two = block(html, 'visits[1].photo');
    const three = block(html, 'visits[2].photo');
    expect(one).not.toContain('<img');
    expect(two).toContain(`src="${second}"`);
    expect(two).not.toContain(third);
    expect(three).toContain(`src="${third}"`);
    expect(three).not.toContain(second);
    expect(block(html, 'visits[1].note')).toContain('value="two"');
    expect(block(html, 'visits[2].note')).toContain('value="three"');
  });
});

it('keeps the photos when the edit is saved without touching them', () => {
  const settled = applyCalculations(fixture.form, fixture.properties);
  const saved = pruneHidden(fixture.form, settled);
  expect(saved).toEqual(fixture.properties);
});
