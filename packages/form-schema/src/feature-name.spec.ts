// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { featureName } from './feature-name';

interface Case {
  why: string;
  fields: string[];
  properties: Record<string, unknown>;
  expected: string | null;
}

const cases = (JSON.parse(readFileSync(join(__dirname, '../../../fixtures/feature-name-cases.json'), 'utf8')) as { cases: Case[] }).cases;

describe('featureName', () => {
  it('has the shared cases', () => {
    expect(cases.length).toBeGreaterThan(10);
  });
  it.each(cases.map((c) => [c.why, c] as const))('%s', (_why, c) => {
    expect(featureName(c.properties, c.fields)).toBe(c.expected);
  });
  it('gives nothing for no properties', () => {
    expect(featureName(null)).toBeNull();
    expect(featureName(undefined, ['a'])).toBeNull();
  });
});
