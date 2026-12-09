// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { DEPRECATED_ITEM_TYPES, ITEM_TYPES } from './item-types.js';

/** The server's own list, read from source so this fails the moment
 *  the two differ (the copy here drifted by two types before). */
function sharedTypesItemTypes(): string[] {
  const src = readFileSync(
    new URL('../../../packages/shared-types/src/item-types.ts', import.meta.url),
    'utf8',
  );
  const block = /export const ITEM_TYPES = \[([\s\S]*?)\] as const;/.exec(src);
  assert.ok(block, 'ITEM_TYPES not found in packages/shared-types/src/item-types.ts');
  // Strip comments first: they mention type names in prose.
  const code = block![1]!.replace(/\/\/.*$/gm, '');
  return [...code.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}

describe('ITEM_TYPES', () => {
  it('matches packages/shared-types exactly, in order', () => {
    assert.deepEqual([...ITEM_TYPES], sharedTypesItemTypes());
  });

  it('offers the types the old copy was missing', () => {
    assert.ok(ITEM_TYPES.includes('point_cloud'));
    assert.ok(ITEM_TYPES.includes('script'));
  });

  it('only marks real types as deprecated', () => {
    for (const t of DEPRECATED_ITEM_TYPES) {
      assert.ok((ITEM_TYPES as readonly string[]).includes(t), t);
    }
  });
});
