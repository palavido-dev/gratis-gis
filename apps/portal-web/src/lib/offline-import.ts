// SPDX-License-Identifier: AGPL-3.0-or-later
import { ZipReader } from './zip-reader';

/** One edit read back from a saved copy of unsent work. */
export interface RecoveredEdit {
  op: 'insert' | 'update' | 'delete';
  dataLayerId: string;
  layerKey: string;
  globalId: string;
  geometry: GeoJSON.Geometry | null;
  properties: Record<string, unknown> | null;
  schemaHash: string;
  baseObservationId?: string;
}

/** One photo or file read back, with its bytes. */
export interface RecoveredFile {
  dataLayerId: string;
  layerKey: string;
  globalId: string;
  fileName: string;
  mimeType: string;
  capturedAt: string;
  blob: Blob;
}

export interface RecoveredWork {
  edits: RecoveredEdit[];
  /** Layer attachments only. A photo from a form question rides in its record's answers instead. */
  files: RecoveredFile[];
  /** Edits in the file that could not be read. */
  skipped: number;
  /**
   * Form-question photos whose record is not in the file (it had already reached the portal). They are not added: a
   * photo answer cannot be put on a record that is already there from here, and as a loose attachment it would be
   * refused on a form. The person is told how many.
   */
  leftOut: number;
}

const MAX_ENTRIES = 5000;

function toDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Read a "saved copy of unsynced work" zip (the one the web app, the
 * Android app and the iOS app all write) for one collection. The file
 * is untrusted (and read whole into memory, which is fine at phone sizes): only the fields below are read, anything of another
 * collection is counted and left out. Nothing is sent here; the caller
 * queues the edits and the normal sync sends them, and the server's
 * create-once rule on the global id means a record that already
 * arrived is never doubled.
 */
export async function readRecoveredWork(
  source: Blob | ArrayBuffer | Uint8Array,
  dataCollectionId: string,
): Promise<RecoveredWork> {
  const zip = await ZipReader.open(source);
  if (!zip.has('pending-edits.json')) {
    throw new Error('This is not a saved copy of unsent work.');
  }
  const manifest = JSON.parse(await zip.readText('pending-edits.json')) as Record<string, unknown>;
  if (manifest.kind !== 'gratisgis-offline-recovery') {
    throw new Error('This is not a saved copy of unsent work.');
  }
  if (manifest.dataCollectionId !== dataCollectionId) {
    throw new Error('wrong-collection');
  }
  const rawRecords = Array.isArray(manifest.records) ? manifest.records.slice(0, MAX_ENTRIES) : [];
  const rawFiles = Array.isArray(manifest.files) ? manifest.files.slice(0, MAX_ENTRIES) : [];
  const edits: RecoveredEdit[] = [];
  let skipped = 0;
  for (const r of rawRecords as Array<Record<string, unknown>>) {
    const op = r.op;
    const dataLayerId = str(r.dataLayerId);
    const layerKey = str(r.layerKey);
    const globalId = str(r.globalId);
    if (
      (op !== 'insert' && op !== 'update' && op !== 'delete') ||
      !dataLayerId ||
      !layerKey ||
      !globalId
    ) {
      skipped += 1;
      continue;
    }
    const geometry = r.geometry && typeof r.geometry === 'object' ? (r.geometry as GeoJSON.Geometry) : null;
    const properties =
      r.properties && typeof r.properties === 'object' && !Array.isArray(r.properties)
        ? (r.properties as Record<string, unknown>)
        : null;
    const base = str(r.baseObservationId);
    edits.push({
      op,
      dataLayerId,
      layerKey,
      globalId,
      geometry,
      properties,
      schemaHash: str(r.schemaHash) ?? '',
      ...(base ? { baseObservationId: base } : {}),
    });
  }
  const files: RecoveredFile[] = [];
  let leftOut = 0;
  for (const f of rawFiles as Array<Record<string, unknown>>) {
    const path = str(f.path);
    const globalId = str(f.globalId);
    if (!path || !globalId || !zip.has(path)) continue;
    // A copy made before the layer was named on each file: take it from the record with the same id.
    const home = edits.find((e) => e.globalId === globalId);
    const dataLayerId = str(f.dataLayerId) ?? home?.dataLayerId ?? null;
    const layerKey = str(f.layerKey) ?? home?.layerKey ?? null;
    if (!dataLayerId || !layerKey) {
      skipped += 1;
      continue;
    }
    const bytes = await zip.readBytes(path);
    const mimeType = str(f.mimeType) ?? 'application/octet-stream';
    const fileName = str(f.fileName) ?? 'file';
    const fieldKey = str(f.fieldKey);
    if (fieldKey) {
      // A photo from a form question belongs in that answer of its own record, where the sync already uploads it.
      const record = edits.find(
        (e) =>
          e.globalId === globalId &&
          e.dataLayerId === dataLayerId &&
          e.layerKey === layerKey &&
          e.op !== 'delete',
      );
      if (!record) {
        leftOut += 1;
        continue;
      }
      // A file taken for an entry of a repeating group is keyed to that entry's id (`visits[~3f9a].photo`).
      if (fieldKey.includes('[~')) {
        const placed = addToEntry(record.properties ?? {}, fieldKey.split('.'), {
          name: fileName,
          mimeType,
          sizeBytes: bytes.byteLength,
          dataUrl: toDataUrl(bytes, mimeType),
        });
        if (placed) record.properties = placed;
        else leftOut += 1;
        continue;
      }
      const answer = Array.isArray(record.properties?.[fieldKey])
        ? (record.properties![fieldKey] as unknown[])
        : [];
      answer.push({ name: fileName, mimeType, sizeBytes: bytes.byteLength, dataUrl: toDataUrl(bytes, mimeType) });
      record.properties = { ...(record.properties ?? {}), [fieldKey]: answer };
      continue;
    }
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    files.push({
      dataLayerId,
      layerKey,
      globalId,
      fileName,
      mimeType,
      capturedAt: str(f.capturedAt) ?? new Date().toISOString(),
      blob: new Blob([copy], { type: mimeType }),
    });
  }
  // The ids that tied files to entries were the phone's own.
  for (const e of edits) if (e.properties) e.properties = stripEntryIds(e.properties) as Record<string, unknown>;
  return { edits, files, skipped, leftOut };
}

const ENTRY_ID = '_eid';

function stripEntryIds(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripEntryIds);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k]) => k !== ENTRY_ID)
        .map(([k, x]) => [k, stripEntryIds(x)]),
    );
  }
  return v;
}

/** Put `item` in the answer at an entry key such as `['visits[~3f9a]', 'photo']`; null when no entry carries that id. */
function addToEntry(
  node: Record<string, unknown>,
  parts: string[],
  item: unknown,
): Record<string, unknown> | null {
  const m = /^([^[\].]+)(?:\[~([^\]]+)\])?$/.exec(parts[0] ?? '');
  if (!m) return null;
  const id = m[1]!;
  const eid = m[2];
  if (eid === undefined) {
    if (parts.length !== 1) return null;
    const answer = Array.isArray(node[id]) ? [...(node[id] as unknown[])] : [];
    answer.push(item);
    return { ...node, [id]: answer };
  }
  if (parts.length === 1) return null;
  const list = Array.isArray(node[id]) ? (node[id] as unknown[]) : null;
  const at = list ? list.findIndex((x) => (x as Record<string, unknown> | null)?.[ENTRY_ID] === eid) : -1;
  if (!list || at < 0) return null;
  const inner = addToEntry(list[at] as Record<string, unknown>, parts.slice(1), item);
  if (!inner) return null;
  const next = [...list];
  next[at] = inner;
  return { ...node, [id]: next };
}
