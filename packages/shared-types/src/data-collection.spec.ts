// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolveCollectionEntry } from './data-collection';

const point = { geometryType: 'Point', addable: true };
const table = { geometryType: null, addable: true };

describe('resolveCollectionEntry', () => {
  it('honours an explicit form', () => {
    expect(resolveCollectionEntry({ mapId: 'm', entry: 'form' }, [point])).toBe('form');
  });

  it('honours an explicit map when there is one', () => {
    expect(resolveCollectionEntry({ mapId: 'm', entry: 'map' }, [table])).toBe('map');
  });

  it('falls back to form when map is asked for but there is no map', () => {
    expect(resolveCollectionEntry({ entry: 'map' }, [point])).toBe('form');
  });

  it('opens a collection with no map form-first', () => {
    expect(resolveCollectionEntry({}, [table])).toBe('form');
  });

  it('keeps an existing map collection map-first by default', () => {
    expect(resolveCollectionEntry({ mapId: 'm' }, [point, table])).toBe('map');
    expect(resolveCollectionEntry({ mapId: 'm', entry: 'auto' }, [point])).toBe('map');
  });

  it('opens a map whose addable layers are all tables form-first', () => {
    expect(resolveCollectionEntry({ mapId: 'm' }, [table])).toBe('form');
  });

  it('ignores layers that are not addable', () => {
    expect(
      resolveCollectionEntry({ mapId: 'm' }, [{ geometryType: 'Point', addable: false }, table]),
    ).toBe('form');
  });

  it('shows the map when nothing is addable at all', () => {
    expect(resolveCollectionEntry({ mapId: 'm' }, [])).toBe('map');
  });
});
