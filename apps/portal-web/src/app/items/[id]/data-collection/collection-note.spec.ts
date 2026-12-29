// SPDX-License-Identifier: AGPL-3.0-or-later
import { collectionNoteOf } from './collection-note';

describe('collectionNoteOf', () => {
  it('describes a collection with no map as forms-only', () => {
    expect(collectionNoteOf({}).where).toBe('forms');
    expect(collectionNoteOf(null).where).toBe('forms');
  });

  it('says where it applies when a map is attached', () => {
    expect(collectionNoteOf({ mapId: 'm1' }).where).toBe('used');
    expect(collectionNoteOf({ mapId: 'm1', layerMarks: 'map' }).where).toBe('marked');
  });
});
