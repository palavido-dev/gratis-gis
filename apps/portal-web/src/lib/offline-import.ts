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
  files: RecoveredFile[];
  /** Edits in the file that belong to another collection or could not be read. */
  skipped: number;
}

const MAX_ENTRIES = 5000;

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Read a "saved copy of unsynced work" zip (the one the web app, the
 * Android app and the iOS app all write) for one collection. The file
 * is untrusted: only the fields below are read, anything of another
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
  for (const f of rawFiles as Array<Record<string, unknown>>) {
    const path = str(f.path);
    const globalId = str(f.globalId);
    const dataLayerId = str(f.dataLayerId);
    const layerKey = str(f.layerKey);
    if (!path || !globalId || !dataLayerId || !layerKey || !zip.has(path)) continue;
    const bytes = await zip.readBytes(path);
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    const mimeType = str(f.mimeType) ?? 'application/octet-stream';
    files.push({
      dataLayerId,
      layerKey,
      globalId,
      fileName: str(f.fileName) ?? 'file',
      mimeType,
      capturedAt: str(f.capturedAt) ?? new Date().toISOString(),
      blob: new Blob([copy], { type: mimeType }),
    });
  }
  return { edits, files, skipped };
}
