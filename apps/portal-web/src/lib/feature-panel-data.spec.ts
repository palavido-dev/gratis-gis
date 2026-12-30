// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureAttachment } from '@gratis-gis/shared-types';
import { pickHeaderPhoto } from './feature-panel-data';

const att = (id: string, mime: string, createdAt: string): FeatureAttachment => ({
  id,
  fileName: id,
  mime,
  sizeBytes: 1,
  storageUrl: '',
  createdAt: createdAt as FeatureAttachment['createdAt'],
  createdBy: 'u',
});

describe('pickHeaderPhoto', () => {
  const rows = [
    att('b', 'image/jpeg', '2026-02-01T00:00:00Z'),
    att('pdf', 'application/pdf', '2026-01-01T00:00:00Z'),
    att('a', 'image/png', '2026-01-15T00:00:00Z'),
    att('c', 'image/jpeg', '2026-03-01T00:00:00Z'),
  ];
  it('takes the oldest image for first and the latest for newest', () => {
    expect(pickHeaderPhoto(rows, 'first')?.id).toBe('a');
    expect(pickHeaderPhoto(rows, 'newest')?.id).toBe('c');
  });
  it('shows nothing for none, or when there is no image', () => {
    expect(pickHeaderPhoto(rows, 'none')).toBeNull();
    expect(pickHeaderPhoto([att('pdf', 'application/pdf', '2026-01-01T00:00:00Z')], 'first')).toBeNull();
  });
});
