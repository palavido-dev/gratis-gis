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

import { logicWarningsFrom } from './logic-warning-core';

describe('the shared check behind every share route', () => {
  const bad = (id: string) => ({ id, type: 'form', title: `Form ${id}`, data: formWith({ xlsform: { relevant: 'x' } }) });
  const items: Record<string, { id: string; type: string; title: string; data?: unknown }> = {
    f1: bad('f1'),
    f2: bad('f2'),
    ok: { id: 'ok', type: 'form', title: 'Fine', data: formWith() },
    c: { id: 'c', type: 'data_collection', title: 'C', data: { formBindings: { a: { formItemId: 'f1' } }, layerForms: { b: { formItemId: 'f2' }, c: { formItemId: 'gone' } } } },
    m: { id: 'm', type: 'map', title: 'M', data: {} },
  };
  const read = async (id: string) => items[id] ?? null;

  it('covers many items at once, once per form, and skips what cannot be read', async () => {
    const w = await logicWarningsFrom(['c', 'f1', 'ok', 'm', 'missing'], read);
    expect(w.map((x) => x.formId).sort()).toEqual(['f1', 'f2']);
  });

  it('never throws when a read fails', async () => {
    expect(await logicWarningsFrom(['f1'], async () => { throw new Error('down'); })).toEqual([]);
  });
});
