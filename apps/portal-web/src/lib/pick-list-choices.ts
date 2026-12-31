// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Question } from '@gratis-gis/form-schema';
import type { PickListData } from '@gratis-gis/shared-types';

/**
 * Put a pick list's entries into the choices of a select-one, select-many or ranking question that names the list and
 * has no inline choices. A list that is not here (not loaded yet, or never cached offline) leaves the question as it was.
 *
 * A ranking whose list was FOUND loses its `pickListId`: the entries are its choices now, even when there are none, and
 * a question that still named a list would look like one still waiting for it. (A ranking's checks always use its
 * choices, so nothing else reads the id.) Select questions keep theirs: their checks skip a question that names a list.
 */
export function resolveQuestionPickList(q: Question, pickLists: Record<string, PickListData>): Question {
  if (q.type !== 'select-one' && q.type !== 'select-many' && q.type !== 'ranking') return q;
  const pickListId = (q as { pickListId?: string }).pickListId;
  if (!pickListId) return q;
  // The more specific inline list wins when the designer authored both.
  if (q.choices && q.choices.length > 0) return q;
  const list = pickLists[pickListId];
  if (!list) return q;
  // A narrowed list compares one of the entry's extra columns, so the values come along.
  const choices = list.entries.map((e) => ({
    value: e.code,
    label: e.label,
    ...(e.values && Object.keys(e.values).length > 0 ? { values: e.values } : {}),
  }));
  if (q.type === 'ranking') {
    const { pickListId: _found, ...rest } = q as typeof q & { pickListId?: string };
    return { ...rest, choices } as Question;
  }
  return { ...q, choices };
}
