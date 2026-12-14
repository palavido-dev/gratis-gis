// SPDX-License-Identifier: AGPL-3.0-or-later
import { pickListColumnKey, pickListColumnProblems, pickListRuleRow, pickListValue } from './pick-list.js';

describe('pick list extra columns', () => {
  it('makes a key from a heading', () => {
    expect(pickListColumnKey('Common name')).toBe('common_name');
    expect(pickListColumnKey('  Latin / Scientific  ')).toBe('latin_scientific');
  });
  it('accepts good columns and refuses bad ones', () => {
    expect(pickListColumnProblems(undefined)).toEqual([]);
    expect(pickListColumnProblems([{ key: 'common_name', label: 'Common name' }])).toEqual([]);
    expect(pickListColumnProblems([{ key: 'code', label: 'Code' }]).length).toBe(1);
    expect(pickListColumnProblems([{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }]).length).toBe(1);
    expect(pickListColumnProblems([{ key: 'Bad Key', label: 'x' }]).length).toBe(1);
    expect(pickListColumnProblems(Array.from({ length: 9 }, (_, i) => ({ key: `c${i}`, label: 'c' }))).length).toBeGreaterThan(0);
  });
  it('flattens an entry, leaving undeclared keys out and blanks as empty', () => {
    const row = pickListRuleRow(
      { code: 'ACRU', label: 'Red maple', values: { common_name: 'Red maple', junk: 'x' } },
      [{ key: 'common_name', label: 'Common name' }, { key: 'latin', label: 'Latin' }],
    );
    expect(row).toEqual({ code: 'ACRU', label: 'Red maple', common_name: 'Red maple', latin: '' });
  });
});

describe('reading values by column key', () => {
  it('ignores inherited names', () => {
    const e = { code: 'A', label: 'a', values: { common_name: 'x' } };
    expect(pickListValue(e, 'constructor')).toBe('');
    expect(pickListValue(e, 'common_name')).toBe('x');
    expect(pickListRuleRow(e, [{ key: 'constructor', label: 'c' }]).constructor).toBe('');
  });
});
