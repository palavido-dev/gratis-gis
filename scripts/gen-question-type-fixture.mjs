#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Writes fixtures/every-question-type.json: one form with every question type
// from the form schema, each three times (at the top level, inside a group,
// inside a repeating group). The Android and iPhone form tests and the web
// test load it and check what each surface can answer against
// docs/question-type-exceptions.json.
//
//   node scripts/gen-question-type-fixture.mjs          # write
//   node scripts/gen-question-type-fixture.mjs --check  # fail when out of date

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { questionTypes } from './check-question-type-parity.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'fixtures', 'every-question-type.json');

/** Layout-only types need no label to be a valid question. */
const CHOICES = [
  { value: 'a', label: 'A' },
  { value: 'b', label: 'B' },
];

/** The extra properties a type needs to be a well formed question. */
function extras(type) {
  switch (type) {
    case 'select-one':
    case 'select-many':
    case 'ranking':
      return { choices: CHOICES };
    case 'image-choice':
      return { choices: CHOICES.map((c) => ({ ...c, imageUrl: 'https://example.invalid/i.png' })) };
    case 'image-display':
    case 'image-hotspot':
      return { imageUrl: 'https://example.invalid/i.png' };
    case 'matrix-single':
    case 'matrix-multi':
      return { rows: [{ id: 'r1', label: 'Row' }], columns: CHOICES };
    case 'matrix-rating':
      return { rows: [{ id: 'r1', label: 'Row' }], max: 5 };
    case 'matrix-dropdown':
      return { rows: [{ id: 'r1', label: 'Row' }], columns: [{ value: 'c1', label: 'Col', choices: CHOICES }] };
    case 'acknowledge':
      return { body: 'Text' };
    case 'calculated':
      return { calculate: { op: 'literal', value: 1 } };
    case 'slider':
      return { min: 0, max: 10, step: 1 };
    case 'pick-feature':
      return { sourceItemId: '00000000-0000-4000-8000-000000000000' };
    case 'route':
      return { profile: 'driving' };
    case 'area-buffer':
      return { maxDistanceMeters: 100 };
    default:
      return {};
  }
}

const SKIP = new Set(['group', 'page']);

export function buildFixture(types) {
  const leaf = types.filter((t) => !SKIP.has(t));
  const make = (type, place) => ({
    id: `${type}__${place}`.replace(/-/g, '_'),
    type,
    label: `${type} (${place})`,
    ...extras(type),
  });
  return {
    schemaVersion: 1,
    title: 'Every question type',
    questions: [
      ...leaf.map((t) => make(t, 'top')),
      {
        id: 'in_group',
        type: 'group',
        label: 'Group',
        children: leaf.map((t) => make(t, 'group')),
      },
      {
        id: 'in_repeat',
        type: 'group',
        label: 'Repeat',
        repeat: { min: 0, max: 3 },
        children: leaf.map((t) => make(t, 'repeat')),
      },
    ],
  };
}

function main() {
  const types = questionTypes(readFileSync(join(ROOT, 'packages/form-schema/src/index.ts'), 'utf8'));
  const text = JSON.stringify(buildFixture(types), null, 2) + '\n';
  if (process.argv.includes('--check')) {
    if (!existsSync(OUT) || readFileSync(OUT, 'utf8') !== text) {
      console.error('fixtures/every-question-type.json is out of date. Run: node scripts/gen-question-type-fixture.mjs');
      process.exit(1);
    }
    console.log('fixtures/every-question-type.json is current');
    return;
  }
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
