// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CrossFilterSelection } from '@gratis-gis/shared-types';
import { latestSelection, setSelection, toggleSelection } from './cross-filter-stack';

const sel = (widgetId: string, value: string | null, stack = false): CrossFilterSelection => ({
  widgetId,
  sourceId: 's',
  field: 'f',
  value,
  label: `${widgetId}:${value}`,
  ...(stack ? { stack: true } : {}),
});

describe('cross-filter stack (#852)', () => {
  it('a chart click replaces the previous chart click', () => {
    const a = toggleSelection([], sel('c1', 'x'));
    const b = toggleSelection(a, sel('c2', 'y'));
    expect(b.map((s) => s.widgetId)).toEqual(['c2']);
  });

  it('the same click twice clears it', () => {
    const a = toggleSelection([], sel('c1', 'x'));
    expect(toggleSelection(a, sel('c1', 'x'))).toEqual([]);
  });

  it('filter widgets stack with each other and with a chart click', () => {
    let l = toggleSelection([], sel('f1', 'a', true));
    l = toggleSelection(l, sel('f2', 'b', true));
    l = toggleSelection(l, sel('c1', 'x'));
    expect(l.map((s) => s.widgetId)).toEqual(['f1', 'f2', 'c1']);
  });

  it('a chart click leaves filter widgets alone, and the next click replaces only the click', () => {
    let l = toggleSelection([], sel('f1', 'a', true));
    l = toggleSelection(l, sel('c1', 'x'));
    l = toggleSelection(l, sel('c2', 'y'));
    expect(l.map((s) => s.widgetId)).toEqual(['f1', 'c2']);
  });

  it('a filter widget’s next pick replaces only its own', () => {
    let l = toggleSelection([], sel('f1', 'a', true));
    l = toggleSelection(l, sel('f2', 'b', true));
    l = toggleSelection(l, sel('f1', 'z', true));
    expect(l.map((s) => `${s.widgetId}=${s.value}`)).toEqual(['f2=b', 'f1=z']);
  });

  it('picking the same value again clears that widget only', () => {
    let l = toggleSelection([], sel('f1', 'a', true));
    l = toggleSelection(l, sel('f2', 'b', true));
    l = toggleSelection(l, sel('f1', 'a', true));
    expect(l.map((s) => s.widgetId)).toEqual(['f2']);
  });

  it('setSelection replaces or removes one widget’s selection', () => {
    let l = setSelection([], 'f1', sel('f1', 'a', true));
    l = setSelection(l, 'f2', sel('f2', 'b', true));
    l = setSelection(l, 'f1', sel('f1', 'c', true));
    expect(l.map((s) => `${s.widgetId}=${s.value}`)).toEqual(['f2=b', 'f1=c']);
    expect(setSelection(l, 'f2', null).map((s) => s.widgetId)).toEqual(['f1']);
    expect(setSelection(l, 'nope', null)).toHaveLength(2);
  });

  it('latestSelection is the last published, or null', () => {
    expect(latestSelection([])).toBeNull();
    expect(latestSelection([sel('a', '1'), sel('b', '2')])?.widgetId).toBe('b');
  });
});
