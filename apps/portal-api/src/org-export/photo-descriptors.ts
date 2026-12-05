// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Form photos captured on the map path have no feature_attachment row.
 * They live only as descriptors [{name, mimeType, sizeBytes, url, key}]
 * in the feature's attributes (sometimes as JSON text inside a string).
 * This pulls those descriptors out so the export can carry the files.
 */
export interface PhotoDescriptor {
  key: string;
  name: string;
  mime: string;
  sizeBytes: number;
}

const KEY = /^feature-attachment\/(?:o\/[0-9a-f-]{36}\/)?[0-9a-fA-F-]{36}$/;

export function photoDescriptors(value: unknown, depth = 0): PhotoDescriptor[] {
  const out: PhotoDescriptor[] = [];
  if (depth > 6 || value == null) return out;
  if (typeof value === 'string') {
    const t = value.trimStart();
    if ((t.startsWith('[') || t.startsWith('{')) && value.includes('feature-attachment/')) {
      try {
        return photoDescriptors(JSON.parse(value) as unknown, depth + 1);
      } catch {
        return out;
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) out.push(...photoDescriptors(v, depth + 1));
    return out;
  }
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (typeof o.key === 'string' && KEY.test(o.key)) {
      out.push({
        key: o.key,
        name: typeof o.name === 'string' && o.name ? o.name : o.key.split('/').pop()!,
        mime: typeof o.mimeType === 'string' ? o.mimeType : 'application/octet-stream',
        sizeBytes: typeof o.sizeBytes === 'number' ? o.sizeBytes : 0,
      });
      return out;
    }
    for (const v of Object.values(o)) out.push(...photoDescriptors(v, depth + 1));
  }
  return out;
}
