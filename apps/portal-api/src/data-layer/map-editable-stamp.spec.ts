// SPDX-License-Identifier: AGPL-3.0-or-later
import { editableSetBy, layerTicked, stampEditableSetBy, withoutEditableSetBy } from './map-editable-stamp.js';

const dl = (id: string, itemId: string, ticked?: boolean, extra: Record<string, unknown> = {}) => ({
  id,
  source: { kind: 'data-layer', itemId },
  interactions: ticked === undefined ? {} : { editingEnabled: ticked },
  ...extra,
});
const map = (...layers: unknown[]) => ({ title: 'm', layers });
const stampOf = (m: unknown, id: string) =>
  editableSetBy(((m as { layers: Array<{ id: string }> }).layers).find((l) => l.id === id));

describe('who ticked a map layer', () => {
  it('counts only a stored true as a tick', () => {
    expect(layerTicked(dl('a', 'x', true))).toBe(true);
    expect(layerTicked(dl('a', 'x', false))).toBe(false);
    expect(layerTicked(dl('a', 'x'))).toBe(false);
  });

  it('stamps a newly ticked layer with the editor and leaves unticked layers unstamped', () => {
    const out = stampEditableSetBy(map(dl('a', 'x', false)), map(dl('a', 'x', true), dl('b', 'y', false), dl('c', 'z')), 'dana');
    expect(stampOf(out, 'a')).toBe('dana');
    expect(stampOf(out, 'b')).toBeNull();
    expect(stampOf(out, 'c')).toBeNull();
  });

  it('keeps the stored stamp when someone else saves the map with the layer still ticked', () => {
    const prev = map(dl('a', 'x', true, { editableSetBy: 'dana' }));
    const out = stampEditableSetBy(prev, map(dl('a', 'x', true, { title: 'renamed' })), 'matt');
    expect(stampOf(out, 'a')).toBe('dana');
  });

  it('discards a stamp the client sends', () => {
    const out = stampEditableSetBy(map(dl('a', 'x', false)), map(dl('a', 'x', true, { editableSetBy: 'owner' })), 'dana');
    expect(stampOf(out, 'a')).toBe('dana');
    const created = stampEditableSetBy(null, map(dl('a', 'x', true, { editableSetBy: 'owner' })), 'dana');
    expect(stampOf(created, 'a')).toBe('dana');
    const unticked = stampEditableSetBy(map(dl('a', 'x', true, { editableSetBy: 'dana' })), map(dl('a', 'x', false, { editableSetBy: 'dana' })), 'matt');
    expect(stampOf(unticked, 'a')).toBeNull();
  });

  it('credits the editor again when a layer is unticked and ticked later, or now draws another layer', () => {
    const ticked = map(dl('a', 'x', true, { editableSetBy: 'dana' }));
    const off = stampEditableSetBy(ticked, map(dl('a', 'x', false)), 'matt');
    expect(stampOf(stampEditableSetBy(off, map(dl('a', 'x', true)), 'matt'), 'a')).toBe('matt');
    expect(stampOf(stampEditableSetBy(ticked, map(dl('a', 'other', true)), 'matt'), 'a')).toBe('matt');
  });

  it('does not stamp layers that are not data layers, and leaves a map without layers alone', () => {
    const out = stampEditableSetBy(null, map({ id: 'g', source: { kind: 'geojson-url' }, interactions: { editingEnabled: true } }), 'dana');
    expect(stampOf(out, 'g')).toBeNull();
    const bare = { title: 'm' };
    expect(stampEditableSetBy(null, bare, 'dana')).toBe(bare);
  });

  it('removes the stamp from a copy that leaves the install', () => {
    const out = withoutEditableSetBy(map(dl('a', 'x', true, { editableSetBy: 'dana' })));
    expect(stampOf(out, 'a')).toBeNull();
    expect(layerTicked((out as { layers: unknown[] }).layers[0])).toBe(true);
  });
});
