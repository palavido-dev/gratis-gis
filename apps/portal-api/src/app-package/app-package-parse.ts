// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import {
  APP_PACKAGE_FORMAT,
  APP_PACKAGE_MAX_DEPENDENCIES,
  APP_PACKAGE_MAX_IMAGES,
  APP_PACKAGE_MAX_IMAGE_BYTES,
  APP_PACKAGE_MAX_IMAGE_TOTAL_BYTES,
  APP_PACKAGE_VERSION,
  type AppPackage,
  type AppPackageDependency,
  type AppPackageImage,
  type AppPackageLayer,
  type CustomAppData,
} from '@gratis-gis/shared-types';

import { isUuidShape } from '../common/uuid-shape.js';

/**
 * Reads an app package from untrusted JSON (#856).
 *
 * A package is a file anyone can write or edit, so nothing in it is
 * believed. This keeps the fields the import uses, checks their shape
 * and size, and returns a fresh object: anything else in the file is
 * dropped, not carried into the stored app.
 *
 * What it does not check is the app itself beyond "an object with a
 * page list": the import runs the app through the same checks a save
 * does (archive-item-check) after the ids are rewritten.
 */

/** Newest app schema version this build knows. See CustomAppData.version. */
const NEWEST_APP_VERSION = 5;

/** Image types a package may carry, with the first bytes each must start with. */
const IMAGE_SIGNATURES: ReadonlyArray<{ mime: string; test: (b: Buffer) => boolean }> = [
  {
    mime: 'image/png',
    test: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', test: (b) => b.length > 6 && b.subarray(0, 3).toString('latin1') === 'GIF' },
  {
    mime: 'image/webp',
    test: (b) =>
      b.length > 12 &&
      b.subarray(0, 4).toString('latin1') === 'RIFF' &&
      b.subarray(8, 12).toString('latin1') === 'WEBP',
  },
];

/** Mime types an export will carry. */
export const PACKAGE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(
  IMAGE_SIGNATURES.map((s) => s.mime),
);

function fail(message: string): never {
  throw new BadRequestException(message);
}

function rec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown, max: number, what: string, required = false): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) fail(`The file has no ${what}.`);
    return undefined;
  }
  if (typeof v !== 'string') fail(`The ${what} in the file must be text.`);
  if (v.length > max) fail(`The ${what} in the file is too long.`);
  return v;
}

function parseLayers(v: unknown): AppPackageLayer[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 500) fail('A dependency in the file lists its layers wrongly.');
  return v.map((l) => {
    const o = rec(l);
    const key = str(o?.key, 200, 'layer key', true)!;
    const fieldsRaw = o?.fields;
    if (!Array.isArray(fieldsRaw) || fieldsRaw.length > 5000) fail('A layer in the file lists its fields wrongly.');
    return {
      key,
      label: str(o?.label, 300, 'layer name') ?? key,
      fields: fieldsRaw.map((f) => {
        const fo = rec(f);
        return {
          name: str(fo?.name, 300, 'field name', true)!,
          type: str(fo?.type, 64, 'field type') ?? 'string',
        };
      }),
    };
  });
}

export function parseDependency(v: unknown): AppPackageDependency {
  const o = rec(v);
  if (!o) fail('A dependency in the file is not an object.');
  const id = str(o.id, 64, 'dependency id', true)!;
  if (!isUuidShape(id)) fail('A dependency in the file has an id that is not valid.');
  const fieldsUsedRaw = o.fieldsUsed;
  let fieldsUsed: AppPackageDependency['fieldsUsed'];
  if (fieldsUsedRaw !== undefined) {
    if (!Array.isArray(fieldsUsedRaw) || fieldsUsedRaw.length > 500) fail('A dependency in the file lists its fields wrongly.');
    fieldsUsed = fieldsUsedRaw.map((e) => {
      const eo = rec(e);
      const fields = eo?.fields;
      if (!Array.isArray(fields) || fields.length > 5000 || !fields.every((f) => typeof f === 'string' && f.length <= 300)) {
        fail('A dependency in the file lists its fields wrongly.');
      }
      return { layerKey: str(eo?.layerKey, 200, 'layer key', true)!, fields: fields as string[] };
    });
  }
  const layers = parseLayers(o.layers);
  return {
    id: id.toLowerCase(),
    type: str(o.type, 64, 'dependency type', true)!,
    title: str(o.title, 300, 'dependency title') ?? '',
    ...(layers ? { layers } : {}),
    ...(fieldsUsed ? { fieldsUsed } : {}),
    ...(o.unavailable === true ? { unavailable: true } : {}),
    ...(o.included === true ? { included: true } : {}),
  };
}

function parseImage(v: unknown): AppPackageImage {
  const o = rec(v);
  if (!o) fail('An image in the file is not an object.');
  const id = str(o.id, 64, 'image id', true)!;
  if (!isUuidShape(id)) fail('An image in the file has an id that is not valid.');
  const data = o.data;
  if (typeof data !== 'string' || data.length === 0) fail('An image in the file has no data.');
  // Refuse an oversized string before decoding it.
  if (data.length > Math.ceil((APP_PACKAGE_MAX_IMAGE_BYTES * 4) / 3) + 8) {
    fail('An image in the file is larger than the 2 MB limit.');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) fail('An image in the file is not valid base64.');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length === 0 || bytes.length > APP_PACKAGE_MAX_IMAGE_BYTES) {
    fail('An image in the file is larger than the 2 MB limit.');
  }
  const sig = IMAGE_SIGNATURES.find((s) => s.test(bytes));
  if (!sig) fail('An image in the file is not a PNG, JPEG, GIF or WebP picture.');
  const fileName = Array.from(str(o.fileName, 255, 'image name') ?? 'image', (c) =>
    c === '/' || c === '\\' || c.charCodeAt(0) < 32 ? '_' : c,
  ).join('');
  return {
    id: id.toLowerCase(),
    fileName,
    // From the bytes, never from the file's own claim.
    mimeType: sig.mime,
    sizeBytes: bytes.length,
    data: bytes.toString('base64'),
  };
}

export function parseAppPackage(raw: unknown): AppPackage {
  const o = rec(raw);
  if (!o) fail('The file is not a GratisGIS app file.');
  if (o.format !== APP_PACKAGE_FORMAT) fail('The file is not a GratisGIS app file.');
  const formatVersion = o.formatVersion;
  if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion < 1) {
    fail('The file has no valid format version.');
  }
  if (formatVersion > APP_PACKAGE_VERSION) {
    fail(
      `This file was made by a newer version of GratisGIS (file format ${formatVersion}; this install reads up to ${APP_PACKAGE_VERSION}). Update this install, or export again from an install on the same version.`,
    );
  }
  const kind = o.kind;
  if (kind !== 'app' && kind !== 'template') fail('The file says neither app nor template.');

  const app = rec(o.app);
  if (!app || !Array.isArray(app.pages)) fail('The file holds no app pages.');
  if (app.pages.length > 200) fail('The app in the file has too many pages.');
  const appVersion = app.version;
  if (typeof appVersion !== 'number' || !Number.isInteger(appVersion) || appVersion < 1) {
    fail('The app in the file has no valid version.');
  }
  if (appVersion > NEWEST_APP_VERSION) {
    fail(
      'The app in this file was saved by a newer version of GratisGIS than this install. Update this install and try again.',
    );
  }

  const depsRaw = o.dependencies;
  if (!Array.isArray(depsRaw)) fail('The file has no dependency list.');
  if (depsRaw.length > APP_PACKAGE_MAX_DEPENDENCIES) fail('The file lists too many dependencies.');
  const dependencies = depsRaw.map(parseDependency);
  const seen = new Set<string>();
  for (const d of dependencies) {
    if (seen.has(d.id)) fail('The file lists the same dependency twice.');
    seen.add(d.id);
  }

  let images: AppPackageImage[] | undefined;
  if (o.images !== undefined) {
    if (!Array.isArray(o.images) || o.images.length > APP_PACKAGE_MAX_IMAGES) {
      fail('The file carries too many images.');
    }
    images = o.images.map(parseImage);
    const total = images.reduce((n, i) => n + i.sizeBytes, 0);
    if (total > APP_PACKAGE_MAX_IMAGE_TOTAL_BYTES) fail('The images in the file add up to more than 6 MB.');
  }

  let theme: AppPackage['theme'];
  if (o.theme !== undefined) {
    const t = rec(o.theme);
    if (!t) fail('The theme in the file is not an object.');
    const id = str(t.id, 64, 'theme id', true)!;
    if (!isUuidShape(id)) fail('The theme in the file has an id that is not valid.');
    const data = rec(t.data);
    if (!data) fail('The theme in the file has no data.');
    const description = str(t.description, 4000, 'theme description');
    theme = {
      id: id.toLowerCase(),
      title: str(t.title, 300, 'theme title') ?? 'Imported theme',
      ...(description ? { description } : {}),
      data,
    };
  }

  let tags: string[] | undefined;
  if (o.tags !== undefined) {
    if (!Array.isArray(o.tags) || o.tags.length > 30 || !o.tags.every((t) => typeof t === 'string' && t.length <= 60)) {
      fail('The tags in the file are not valid.');
    }
    tags = o.tags as string[];
  }
  let notes: string[] | undefined;
  if (Array.isArray(o.notes)) {
    notes = o.notes.filter((n): n is string => typeof n === 'string' && n.length <= 500).slice(0, 20);
  }
  const description = str(o.description, 4000, 'description');
  const exportedAt = typeof o.exportedAt === 'string' ? o.exportedAt.slice(0, 40) : '';

  return {
    format: APP_PACKAGE_FORMAT,
    formatVersion,
    exportedAt,
    kind,
    title: str(o.title, 300, 'title') ?? 'Imported app',
    ...(description ? { description } : {}),
    ...(tags ? { tags } : {}),
    app: app as unknown as CustomAppData,
    dependencies,
    ...(theme ? { theme } : {}),
    ...(images && images.length > 0 ? { images } : {}),
    ...(notes && notes.length > 0 ? { notes } : {}),
  };
}
