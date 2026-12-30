// SPDX-License-Identifier: AGPL-3.0-or-later
import { formIdsOfCollection, logicWarningsFor } from './logic-share-warning';

const formWith = (meta?: Record<string, unknown>) => ({
  schemaVersion: 1,
  id: 'f',
  title: 'T',
  questions: [{ id: 'a', type: 'text', label: 'A', ...(meta ? { meta } : {}) }],
});

describe('logic warnings before sharing', () => {
  it('counts unresolved imported logic on a form', async () => {
    const w = await logicWarningsFor({ id: 'f', type: 'form', title: 'Survey', data: formWith({ xlsform: { relevant: "regex(., 'a')" } }) });
    expect(w).toEqual([{ formId: 'f', title: 'Survey', count: 1 }]);
  });

  it('says nothing for a form with none, or for other item types', async () => {
    expect(await logicWarningsFor({ id: 'f', type: 'form', title: 'S', data: formWith() })).toEqual([]);
    expect(await logicWarningsFor({ id: 'm', type: 'map', title: 'M', data: {} })).toEqual([]);
  });

  it('finds the forms a collection uses', () => {
    expect(
      formIdsOfCollection({ formBindings: { a: { formItemId: 'x' } }, layerForms: { 'l|k': { formItemId: 'y' }, 'l|j': { formItemId: null }, 'l|i': { formItemId: 'x' } } }).sort(),
    ).toEqual(['x', 'y']);
  });
});
