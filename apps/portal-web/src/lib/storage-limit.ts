// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The storage limit as the web app sees it. The server answers a
 * refused upload with 413 and `code: "storage_limit_reached"`; the
 * admin page reads the same org's usage to draw a bar.
 */
export const STORAGE_LIMIT_CODE = 'storage_limit_reached';

/** An upload the organization's storage limit refused. */
export class StorageFullError extends Error {
  readonly code = STORAGE_LIMIT_CODE;
  constructor(message = 'Storage is full.') {
    super(message);
    this.name = 'StorageFullError';
  }
}

/** True for a refused-upload body: 413 with the storage limit code. */
export function isStorageFullResponse(status: number, body: string): boolean {
  if (status !== 413) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      (parsed as { code?: unknown }).code === STORAGE_LIMIT_CODE
    );
  } catch {
    return false;
  }
}

/**
 * True when a failed response is the storage limit refusal. Reads a
 * copy of the body, so the caller can still read the original.
 */
export async function isStorageFullFetch(res: Response): Promise<boolean> {
  if (res.status !== 413) return false;
  return isStorageFullResponse(
    res.status,
    await res
      .clone()
      .text()
      .catch(() => ''),
  );
}

export type StorageTone = 'ok' | 'nearly' | 'full';

export interface StorageBar {
  /** Whole percent for the bar width, 0 to 100. */
  fill: number;
  /** Whole percent used, which can pass 100. */
  percent: number;
  tone: StorageTone;
}

/** Bar state for `used` of `limit` bytes. Nearly from 80%, full at 100%. */
export function storageBar(used: number, limit: number): StorageBar {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
    return { fill: 0, percent: 0, tone: 'ok' };
  }
  const percent = Math.max(0, Math.floor((used / limit) * 100));
  return {
    fill: Math.min(100, percent),
    percent,
    tone: percent >= 100 ? 'full' : percent >= 80 ? 'nearly' : 'ok',
  };
}
