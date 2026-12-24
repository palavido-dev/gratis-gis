// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The request and the answer of the row hash route (GET .../row-hashes). The hashing itself is in
// row-hash.ts; the page of stored values comes from DataLayerEngine.readHashPage.

import { BadRequestException } from '@nestjs/common';

import {
  allowedKinds,
  compareCodeUnits,
  defaultKind,
  hashAttributes,
  hashGeometry,
  isExcludedField,
  isHashKind,
  KIND_TAG,
  ROW_HASH_SPEC,
  type Grid,
  type HashedField,
  type HashKind,
  type RawCell,
} from './row-hash.js';

export interface HashLayerField {
  name: string;
  label?: string;
  type: string;
  storage?: { numberKind?: string; withTime?: boolean } | undefined;
}

export interface HashFieldInfo {
  name: string;
  /** What the person sees; the add-in matches a source field by name and then by this. */
  label: string;
  portalType: string;
  /** The kind the field is hashed as, or null when the portal type cannot be hashed (yes/no, multi select). */
  kind: HashKind | null;
  tag: number | null;
}

export const HASH_PAGE_DEFAULT = 2000;
export const HASH_PAGE_MAX = 5000;

export interface HashRequest {
  fields: HashFieldInfo[];
  hashed: HashedField[];
  grid: Grid | null;
  /** Zero asks for the field list alone. */
  limit: number;
  after: string | null;
  asOf: Date | null;
}

function oneNumber(raw: string | undefined, name: string): number | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new BadRequestException(`${name} must be a number.`);
  return n;
}

/** The fields in hash order, each with the kind it is hashed as (the caller's hint, else the default). */
export function planHashFields(
  layerFields: readonly HashLayerField[],
  hintsRaw: string | undefined,
): HashFieldInfo[] {
  const hints = new Map<string, HashKind>();
  const byName = new Map(layerFields.map((f) => [f.name, f] as const));
  if (hintsRaw !== undefined && hintsRaw !== '') {
    for (const part of hintsRaw.split(',')) {
      const at = part.lastIndexOf(':');
      const name = at < 0 ? part : part.slice(0, at);
      const kind = at < 0 ? '' : part.slice(at + 1);
      const f = byName.get(name);
      if (!f || isExcludedField(f.name)) {
        throw new BadRequestException(`kinds names "${name}", which is not a field this route hashes.`);
      }
      if (!isHashKind(kind)) {
        throw new BadRequestException(
          `kinds gives "${name}" the kind "${kind}". The kinds are text, int, double, datetime, dateonly, timeonly, offsetdatetime and guid.`,
        );
      }
      if (!allowedKinds(f.type).includes(kind)) {
        throw new BadRequestException(
          `"${name}" is a ${f.type} field on the portal, so it cannot be hashed as ${kind}. It can be hashed as: ${allowedKinds(f.type).join(', ') || 'nothing (not supported)'}.`,
        );
      }
      hints.set(name, kind);
    }
  }
  return layerFields
    .filter((f) => !isExcludedField(f.name))
    .map((f): HashFieldInfo => {
      const kind = hints.get(f.name) ?? defaultKind(f);
      return {
        name: f.name,
        label: f.label?.trim() ? f.label : f.name,
        portalType: f.type,
        kind,
        tag: kind === null ? null : KIND_TAG[kind],
      };
    })
    .sort((a, b) => compareCodeUnits(a.name, b.name));
}

export function parseHashRequest(
  layer: { fields: readonly HashLayerField[]; geometryType?: string | null },
  q: Record<string, string | undefined>,
  isUuid: (s: string) => boolean,
): HashRequest {
  const fields = planHashFields(layer.fields, q.kinds);
  const hashed = fields.filter((f): f is HashFieldInfo & { kind: HashKind } => f.kind !== null).map((f) => ({
    name: f.name,
    kind: f.kind,
  }));
  const limitRaw = oneNumber(q.limit, 'limit');
  const limit = limitRaw === null ? HASH_PAGE_DEFAULT : Math.floor(limitRaw);
  if (limit < 0 || limit > HASH_PAGE_MAX) {
    throw new BadRequestException(`limit must be from 0 to ${HASH_PAGE_MAX}. Zero returns the field list alone.`);
  }
  const hasGeometry = layer.geometryType !== null && layer.geometryType !== undefined;
  const xmin = oneNumber(q.xmin, 'xmin');
  const ymin = oneNumber(q.ymin, 'ymin');
  const resolution = oneNumber(q.resolution, 'resolution');
  let grid: Grid | null = null;
  if (xmin !== null || ymin !== null || resolution !== null) {
    if (xmin === null || ymin === null || resolution === null || !(resolution > 0)) {
      throw new BadRequestException('xmin, ymin and resolution go together, and resolution must be above zero.');
    }
    grid = { xmin, ymin, resolution };
  }
  if (hasGeometry && limit > 0 && grid === null) {
    throw new BadRequestException(
      'This layer has shapes, so xmin, ymin and resolution of the export grid are needed to hash them.',
    );
  }
  let after: string | null = null;
  if (q.after !== undefined && q.after !== '') {
    if (!isUuid(q.after)) throw new BadRequestException('after must be the id the last page ended on.');
    after = q.after.toLowerCase();
  }
  let asOf: Date | null = null;
  if (q.asOf !== undefined && q.asOf !== '') {
    const d = new Date(q.asOf);
    if (!Number.isFinite(d.getTime())) throw new BadRequestException('asOf must be an RFC 3339 timestamp.');
    asOf = d;
  }
  return { fields, hashed, grid, limit, after, asOf };
}

export interface HashPageRow {
  id: string;
  cells: Record<string, [string | null, string | null]>;
  wkbHex: string | null;
}

export interface HashPageAnswer {
  hashSpec: number;
  syncVersion: number;
  asOf: string;
  hasGeometry: boolean;
  fields: HashFieldInfo[];
  rows: Array<{ id: string; attr: string; geom: string; unfitFields?: string[] }>;
  nextCursor: string | null;
}

export function answerHashPage(args: {
  request: HashRequest;
  hasGeometry: boolean;
  syncVersion: number;
  asOf: Date;
  page: { rows: HashPageRow[]; nextCursor: string | null };
}): HashPageAnswer {
  const rows = args.page.rows.map((r) => {
    const h = hashAttributes(args.request.hashed, r.cells as Record<string, RawCell>);
    const g = hashGeometry(
      r.wkbHex === null ? null : Buffer.from(r.wkbHex, 'hex'),
      args.request.grid,
      args.hasGeometry,
    );
    return {
      id: r.id,
      attr: h.attr,
      geom: g.geom,
      ...(h.unfitFields.length > 0 ? { unfitFields: h.unfitFields } : {}),
    };
  });
  return {
    hashSpec: ROW_HASH_SPEC,
    syncVersion: args.syncVersion,
    asOf: args.asOf.toISOString(),
    hasGeometry: args.hasGeometry,
    fields: args.request.fields,
    rows,
    nextCursor: args.page.nextCursor,
  };
}
