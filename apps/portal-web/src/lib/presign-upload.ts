// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one client for `POST /api/portal/storage/presign-upload`.
 *
 * Three callers (feature attachments, form attachments, the file item
 * wizard) each hand-rolled the same request, and none of them sent the
 * file size. The server only signs Content-Length into the presigned
 * PUT when the client declares `sizeBytes`, so without it the per-kind
 * cap was advisory: the browser compared `file.size` against the
 * echoed `maxBytes`, and anything that skipped that check could PUT as
 * many bytes as it liked. Routing every presign through here makes the
 * size mandatory at the type level.
 *
 * `fetchImpl` exists for the offline queue drain, which replays through
 * its own fetch wrapper (retry classification, auth refresh) rather
 * than the bare global.
 */
import { parseApiError } from '@/lib/api-error';
import { isStorageFullResponse } from '@/lib/storage-limit';

/** Mirrors `PresignResult` in portal-api's storage.service.ts. */
export interface PresignResponse {
  /** URL the browser PUTs the bytes to. Short-lived. */
  uploadUrl: string;
  /** URL persisted on the owning entity after the upload completes. */
  publicUrl: string;
  /** Object key inside the bucket, without a leading slash. */
  key: string;
  /** The MIME type the PUT must match. */
  contentType: string;
  /** Per-kind cap the server enforced against `sizeBytes`. */
  maxBytes: number;
}

/** Kinds the browser may presign for; `map-icon` is server-side only. */
export type PresignKind =
  | 'item-thumb'
  | 'group-thumb'
  | 'user-avatar'
  | 'org-hero'
  | 'feature-attachment'
  | 'item-file'
  | 'item-tile-layer'
  | 'item-point-cloud';

export interface PresignUploadArgs {
  kind: PresignKind;
  contentType: string;
  /** Exact byte length of the blob about to be PUT. Signed into the URL. */
  sizeBytes: number;
  fetchImpl?: typeof fetch;
}

function parseRetryAfter(v: string | null): number | null {
  const n = v === null ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export const PRESIGN_UPLOAD_ENDPOINT = '/api/portal/storage/presign-upload';

/**
 * A refused presign. Carries the HTTP status because the batch
 * uploaders (point cloud, tile layer) classify a 5xx or 429 as worth
 * retrying and anything else as final; the message alone cannot tell
 * them which. Everything that only wants the sentence can keep
 * catching plain `Error`.
 */
export class PresignUploadError extends Error {
  readonly status: number;
  /** The organization's storage limit refused it (413 `storage_limit_reached`). */
  readonly storageFull: boolean;
  /** Seconds the server asked us to wait (Retry-After), if it said. */
  readonly retryAfterSec: number | null;

  constructor(
    message: string,
    status: number,
    storageFull = false,
    retryAfterSec: number | null = null,
  ) {
    super(message);
    this.retryAfterSec = retryAfterSec;
    this.name = 'PresignUploadError';
    this.status = status;
    this.storageFull = storageFull;
  }

  /** Transient by the same rule the batch uploader applies to the PUT. */
  get retryable(): boolean {
    return this.status >= 500 || this.status === 429;
  }
}

/**
 * Request a presigned PUT. Throws a PresignUploadError whose message is
 * already the sentence to show (an over-cap size comes back as the
 * server's own "File is too large ..." text), so callers do not need a
 * second client-side size check.
 */
export async function presignUpload({
  kind,
  contentType,
  sizeBytes,
  fetchImpl = fetch,
}: PresignUploadArgs): Promise<PresignResponse> {
  const res = await fetchImpl(PRESIGN_UPLOAD_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind, contentType, sizeBytes }),
  });
  if (!res.ok) {
    // Read a copy first: the body can only be read once and the
    // sentence below needs it too.
    const storageFull = isStorageFullResponse(
      res.status,
      await res
        .clone()
        .text()
        .catch(() => ''),
    );
    throw new PresignUploadError(
      await parseApiError(res, 'Could not start upload'),
      res.status,
      storageFull,
      parseRetryAfter(res.headers.get('retry-after')),
    );
  }
  return (await res.json()) as PresignResponse;
}

/**
 * The sentence to show for a failed presign. A refusal because the
 * organization's storage is full reads in the viewer's language; any
 * other failure keeps the server's own sentence.
 */
export function presignErrorText(
  err: unknown,
  t: (key: string) => string,
  fallback: string,
): string {
  if (err instanceof PresignUploadError && err.storageFull) {
    return t('storageLimit.uploadRefused');
  }
  return err instanceof Error ? err.message : fallback;
}
