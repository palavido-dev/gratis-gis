// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { assertRulesAllow } from './assistant-edit.service.js';

const rules = [{ enabled: true }];
const ops = [
  { kind: 'update_rows', ids: [], set: {} },
  { kind: 'add_rows', features: [] },
  { kind: 'calculate_field' },
  { kind: 'map_values' },
  { kind: 'update_where' },
] as never[];

describe('assertRulesAllow', () => {
  it.each(ops.map((o) => [(o as { kind: string }).kind, o]))('refuses %s on a layer with rules', (_k, op) => {
    expect(() => assertRulesAllow(op as never, rules)).toThrow(BadRequestException);
  });
  it('allows a field add and a row delete', () => {
    expect(() => assertRulesAllow({ kind: 'add_field' } as never, rules)).not.toThrow();
    expect(() => assertRulesAllow({ kind: 'delete_rows', ids: [] } as never, rules)).not.toThrow();
  });
  it('allows everything when no rule is enabled, or there are none', () => {
    for (const op of ops) {
      expect(() => assertRulesAllow(op, [{ enabled: false }])).not.toThrow();
      expect(() => assertRulesAllow(op, undefined)).not.toThrow();
      expect(() => assertRulesAllow(op, [])).not.toThrow();
    }
  });
});
