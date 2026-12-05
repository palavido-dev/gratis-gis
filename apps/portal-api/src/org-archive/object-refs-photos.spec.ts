// SPDX-License-Identifier: AGPL-3.0-or-later
import { rewriteJson, type Rewriter } from './object-refs.js';

const OLD = 'feature-attachment/o/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222';
const NEW = 'feature-attachment/o/33333333-3333-3333-3333-333333333333/44444444-4444-4444-4444-444444444444';

describe('restoring map-path form photos', () => {
  const rw: Rewriter = {
    objects: new Map([[OLD, { key: NEW, url: `/api/portal/storage/${NEW}` }]]),
    ids: new Map([['55555555-5555-5555-5555-555555555555', '66666666-6666-6666-6666-666666666666']]),
  };
  const photoRw: Rewriter = { objects: rw.objects, ids: new Map() };

  it('points a descriptor at the copied object, as a list or as JSON text', () => {
    const d = { name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 5, key: OLD, url: `/api/portal/storage/${OLD}` };
    const out = rewriteJson({ photos: [d] }, photoRw) as { photos: Array<typeof d> };
    expect(out.photos[0]!.key).toBe(NEW);
    expect(out.photos[0]!.url).toContain(NEW);
    expect(out.photos[0]!.url).not.toContain(OLD);
    const text = rewriteJson({ photos: JSON.stringify([d]) }, photoRw) as { photos: string };
    expect(text.photos).toContain(NEW);
    expect(text.photos).not.toContain(OLD);
  });

  it('leaves a bare id in user data alone', () => {
    const out = rewriteJson({ note: '55555555-5555-5555-5555-555555555555' }, photoRw);
    expect(out.note).toBe('55555555-5555-5555-5555-555555555555');
  });
});
