// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UNCAPTURABLE_QUESTION_TYPES } from './index.js';

// The phones keep their own copy of the types no runtime can capture, so a form that marks one required still goes
// through. A type added to or taken off the schema's set must change both copies, or a phone would tell people a form
// cannot be sent when it can (or the other way round).
const root = join(__dirname, '../../..');

function quoted(text: string): string[] {
  return [...text.matchAll(/"([a-z-]+)"/g)].map((m) => m[1] ?? '').sort();
}

describe('the phones copy of the uncapturable question types', () => {
  const schema = [...UNCAPTURABLE_QUESTION_TYPES].sort();

  it('matches on Android', () => {
    const src = readFileSync(
      join(root, 'clients/android/feature/forms/src/main/kotlin/org/gratisgis/field/feature/forms/WebOnlyQuestions.kt'),
      'utf8',
    );
    const m = src.match(/UNCAPTURABLE = (?:setOf|emptySet)(?:<String>)?\(([^)]*)\)/);
    expect(m).not.toBeNull();
    expect(quoted(m?.[1] ?? '')).toEqual(schema);
  });

  it('matches on iPhone', () => {
    const src = readFileSync(join(root, 'clients/ios/GratisField/Core/Forms/WebOnlyQuestions.swift'), 'utf8');
    const m = src.match(/uncapturable: Set<String> = \[([^\]]*)\]/);
    expect(m).not.toBeNull();
    expect(quoted(m?.[1] ?? '')).toEqual(schema);
  });
});
