// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PickListData } from '@gratis-gis/shared-types';
import { isRemovedRankedValue, rankingChoicesKnown } from './form-value-update';
import { resolveQuestionPickList } from './pick-list-choices';

const list = (codes: string[]): PickListData =>
  ({ version: 3, entries: codes.map((c) => ({ code: c, label: c.toUpperCase() })) }) as PickListData;

const ranking = { id: 'r', type: 'ranking', label: 'R', pickListId: 'pl1', choices: [] } as never;

describe('resolveQuestionPickList for a ranking', () => {
  it('leaves a ranking whose list is not here still naming it, so its values are not called removed', () => {
    const q = resolveQuestionPickList(ranking, {}) as { pickListId?: string; choices: unknown[] };
    expect(q.pickListId).toBe('pl1');
    expect(rankingChoicesKnown(q as never)).toBe(false);
  });

  it('puts the entries in and marks only the value that is gone as removed once the list is here', () => {
    const q = resolveQuestionPickList(ranking, { pl1: list(['a', 'b']) }) as { pickListId?: string; choices: { value: string }[] };
    expect(q.choices.map((c) => c.value)).toEqual(['a', 'b']);
    expect(q.pickListId).toBeUndefined();
    expect(rankingChoicesKnown(q)).toBe(true);
    expect(isRemovedRankedValue(q, 'a')).toBe(false);
    expect(isRemovedRankedValue(q, 'gone')).toBe(true);
  });

  it('knows the choices when the list is here but empty, so every value is shown as removed and can be taken out', () => {
    const q = resolveQuestionPickList(ranking, { pl1: list([]) }) as { pickListId?: string; choices: unknown[] };
    expect(q.choices).toEqual([]);
    expect(q.pickListId).toBeUndefined();
    expect(rankingChoicesKnown(q as never)).toBe(true);
    expect(isRemovedRankedValue(q as never, 'a')).toBe(true);
  });

  it('keeps the list id on a select question, whose checks skip a question that names a list', () => {
    const select = { id: 's', type: 'select-many', label: 'S', pickListId: 'pl1', choices: [] } as never;
    const q = resolveQuestionPickList(select, { pl1: list(['a']) }) as { pickListId?: string };
    expect(q.pickListId).toBe('pl1');
  });
});
