// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Drains the offline write queue against the live API. Slice 5 of the
 * Field Maps arc (#199): the part that turns the runtime from
 * "offline-readable" into "offline-editable with eventual consistency."
 *
 * Pairs with offline-store's queue store: feature edits captured while
 * offline (or that failed online) land there as QueueRecord rows with
 * syncStatus='pending'. This module walks the pending/failed set,
 * replays each record's original API call, and updates each row's
 * status based on the outcome.
 *
 * Design notes:
 *
 *   - **Per-record isolation.** Each record syncs in its own try/catch.
 *     One stuck record never blocks the others; a 409 conflict on one
 *     edit doesn't strand a different layer's insert behind it.
 *
 *   - **Idempotent inserts.** Inserts carry a client-generated
 *     globalId so a re-drained queue (or a sync that succeeded
 *     server-side but lost the success response) doesn't double-create
 *     the feature. The portal-api v3 features service accepts the
 *     client-supplied globalId via the COALESCE($1::uuid,
 *     gen_random_uuid()) shape.
 *
 *   - **Retry policy.** A transient failure (network, 5xx, expired
 *     session, rate limit) marks the record 'failed', keeping its
 *     failure reason + retryCount, and the next sync run picks it up
 *     again. A deterministic refusal (validator 400, sharing 403, a
 *     409, and other 4xx) marks it 'rejected' instead: the same bytes
 *     would get the same answer, so no drain retries it. The runtime
 *     shows rejected records with their reason and offers retry
 *     (`retryRejected`, back to 'pending') or discard
 *     (`discardRejected`). The split lives in shared-types
 *     `replayOutcomeForStatus` so it is unit tested.
 *
 *   - **Backoff.** A failed row waits out a ladder before it is picked
 *     up again (shared-types `queueRetryDelayMs`), so a 500 is no
 *     longer retried at full speed on every trigger forever. A
 *     network-level failure is exempt: it means the radio is down, not
 *     that the row is bad, and charging it to the ladder would make a
 *     worker who just walked back into coverage wait. A person
 *     pressing "Sync now" passes `manual` and skips the wait.
 *
 *   - **Per-feature ordering.** The queue can hold more than one
 *     outstanding edit for a feature, so each pass replays only that
 *     feature's OLDEST claimable row, and skips the feature entirely
 *     while its oldest row is parked or in flight. Without that, an
 *     update overtakes the insert it depends on, 404s, and parks as
 *     terminally rejected. `queueChainHeads` is the rule; the service
 *     worker mirrors it.
 *
 *   - **checkOnly before transfer.** Updates and deletes dry-run the
 *     same PATCH/DELETE path with `checkOnly=true` before the real
 *     write (#329 / R4-offline-checkonly). A schema refusal or a 409
 *     conflict parks the row without applying anything; the server
 *     still records a syncConflicts artifact on conflict. Inserts
 *     have no checkOnly on the API, so they go straight to POST.
 *
 *   - **Conflict guard.** Updates and deletes send the row's
 *     `baseObservationId` (the cached feature's `_observation_id` when
 *     the edit was queued) on both the dry run and the real write, so
 *     the server can answer 409 instead of last writer wins. A 409 on
 *     an update whose `current` already holds the queued values is the
 *     device's own earlier write whose response was lost
 *     (shared-types `isOwnEditEcho`), and the row is done. After an
 *     update lands, the same account's later queued rows of that
 *     feature, and its cached copy if no newer token has arrived,
 *     move to the new head (`rebaseFeatureHead`).
 *     docs/sync-protocol.md.
 *
 *   - **No conflict resolution UI here.** That belongs to the runtime
 *     (it has the FormRuntime, the user, and the original record's
 *     view of the world). This module surfaces failures via
 *     QueueRecord.failure, as a code rather than a sentence, and the
 *     runtime turns it into words in the reader's language.
 *
 *   - **Rows belong to the account that captured them.** The drain
 *     runs as `currentUserId` and sees only rows that account owns,
 *     plus legacy rows with no owner (shared-types
 *     `isQueueRowOwnedBy`). A row another account parked on this
 *     device is never claimed, never counted in `remaining`, never
 *     sent: the server stamps `submitted_by` from the caller, so
 *     sending it would attribute one person's capture to another.
 *
 *   - **Global order is queuedAt, and only best-effort.** Across
 *     DIFFERENT features the heads are replayed oldest first so the
 *     server sees roughly the sequence it would have online, but a
 *     failure on one feature does not pause the others. That is safe
 *     because features are independent on the server; the one real
 *     dependency, between edits to the SAME feature, is handled by
 *     the per-feature rule above and does not rely on this ordering.
 */

import {
  claimQueueRow,
  deletePendingBlob,
  deletePendingBlobsForFeature,
  deleteQueueRecord,
  listPendingBlobs,
  listPendingBlobsForFeature,
  listQueue,
  listQueueAllOwners,
  listQueueByStatus,
  newUuid,
  rebaseFeatureHead,
  updateQueueRecord,
  type PendingBlob,
  type QueueRecord,
} from './offline-store';
import { uploadPendingAttachmentsInResponse } from './form-attachment-upload';
import { parseApiErrorDetail } from './api-error';
import {
  isOwnEditEcho,
  isQueueRowClaimable,
  isQueueRowOwnedBy,
  queueChainHeads,
  replayOutcomeForStatus,
  type OfflineMessage,
} from '@gratis-gis/shared-types';

/**
 * Outcome of a single sync run. `processed` includes successes,
 * transient failures and rejections; `synced` is the slice that made
 * it to the server. `remaining` is what's still retryable (pending or
 * failed) when the run ends; `rejected` counts the parked rows, both
 * from this run and earlier ones, since they need a person either way.
 */
export interface SyncResult {
  processed: number;
  synced: number;
  failed: number;
  rejected: number;
  remaining: number;
  errors: Array<{
    recordId: string;
    op: QueueRecord['op'];
    layerLabel: string;
    reason: OfflineMessage;
    terminal: boolean;
  }>;
}

/**
 * A replay failure, carrying the structured reason that will be written
 * to the row and rendered later, possibly on a different device by a
 * different person in a different language.
 *
 * `Error.message` holds the code rather than a sentence: nothing reads
 * it except a console trace, and putting English there would be the
 * same mistake one indirection down.
 */
class ReplayFailure extends Error {
  readonly offline: OfflineMessage;
  /** Which request failed and with what HTTP status, when the failure
   *  came from a response. Lets a caller tell one refusal from another
   *  (a 403 on an attachment register is a layer setting, not a blip)
   *  without parsing the reason text. */
  readonly step?: ReplayStep;
  readonly status?: number;

  constructor(
    offline: OfflineMessage,
    origin?: { step: ReplayStep; status: number },
  ) {
    super(offline.code);
    this.offline = offline;
    if (origin) {
      this.step = origin.step;
      this.status = origin.status;
    }
    this.name = 'ReplayFailure';
  }
}

/**
 * Thrown by replayRecord when the server refused the edit for a
 * reason a retry cannot change. syncQueue parks the row instead of
 * marking it failed.
 */
class ReplayRejected extends ReplayFailure {
  constructor(
    offline: OfflineMessage,
    origin?: { step: ReplayStep; status: number },
  ) {
    super(offline, origin);
    this.name = 'ReplayRejected';
  }
}

/**
 * Thrown when the request never reached a server at all: fetch itself
 * rejected because the radio is down or we are at the edge of
 * coverage. Distinct from an HTTP failure because it must not count
 * against the row's retry budget; see the handler in syncQueue.
 */
class ReplayUnreachable extends ReplayFailure {
  constructor(offline: OfflineMessage) {
    super(offline);
    this.name = 'ReplayUnreachable';
  }
}

/** fetch, with a network-level rejection relabelled so the drain can
 *  tell "no signal" from "the server said no". */
/** The header every offline replay carries; portal-api's JWT strategy reads it. LOCKSTEP with public/sw.js. */
export const OFFLINE_REPLAY_HEADER = 'x-gratis-offline-replay';

/** True for a path on this site (`/api/portal/...`), false for an absolute URL such as a storage upload. */
export function isPortalRequest(input: string): boolean {
  return input.startsWith('/') && !input.startsWith('//');
}

async function replayFetch(
  input: string,
  init?: RequestInit,
): Promise<Response> {
  try {
    // Marks the request as a replay of a record queued offline. A record captured before a field became a
    // pick list can hold a value the list does not have, and the person cannot edit it from the outbox, so
    // the server accepts it (and flags it) for a list built from existing values. See OFFLINE_REPLAY_HEADER.
    // Only requests to the portal carry it: a direct upload to an external store would have to allow the header
    // in its CORS rules and may refuse the request otherwise.
    if (!isPortalRequest(input)) return await fetch(input, init);
    const headers = { ...(init?.headers as Record<string, string> | undefined), [OFFLINE_REPLAY_HEADER]: '1' };
    return await fetch(input, { ...init, headers });
  } catch (err) {
    throw new ReplayUnreachable(
      err instanceof Error && err.message
        ? {
            code: 'sync.networkUnavailableDetail',
            params: { error: err.message },
          }
        : { code: 'sync.networkUnavailable' },
    );
  }
}

/** The structured reason for anything thrown while replaying: ours as
 *  is, anything else as the unexpected fallback. Exported so a caller
 *  that runs uploadPendingBlobsForFeature on its own (the online save)
 *  can report a failure the same way the drain does. */
export function replayErrorReason(err: unknown): OfflineMessage {
  return err instanceof ReplayFailure ? err.offline : unexpectedReason(err);
}

/** The reason to record for something thrown that is not one of ours:
 *  an IndexedDB write refused mid-drain, say. There is no code for it
 *  because this build did not expect it, so the text is carried as is
 *  rather than reduced to "sync failed". */
function unexpectedReason(err: unknown): OfflineMessage {
  return {
    code: 'sync.unexpected',
    params: { error: err instanceof Error ? err.message : String(err) },
  };
}

/**
 * Drain the queue for a single deployment. Caller decides when to
 * fire (online-event listener, manual button, etc). Returns a
 * structured summary so the UI can render success / mixed-result /
 * all-failed states.
 *
 * The optional `onProgress` callback is invoked as each record
 * completes so a long sync (50+ records) can show a live counter.
 */
export async function syncQueue(
  dataCollectionId: string,
  opts: {
    /**
     * The account this drain runs as: the signed-in user's portal id,
     * which the page already holds from its server render. Only rows
     * this account owns (or legacy rows with no owner) are listed,
     * claimed, sent or counted. Required rather than read from the
     * persisted device identity so a page cannot drain before the
     * identity guard has written it.
     */
    currentUserId: string;
    onProgress?: (done: number, total: number) => void;
    /**
     * Set when a person pressed "Sync now". Skips the retry backoff:
     * they are watching, and a button that silently declines to do
     * anything because a ladder they cannot see says "not yet" reads
     * as broken. Automatic triggers leave it unset.
     */
    manual?: boolean;
  },
): Promise<SyncResult> {
  const now = Date.now();
  const { currentUserId } = opts;
  const claimOpts = { ignoreBackoff: opts.manual === true };
  // One list, one policy. `queueChainHeads` picks at most ONE row per
  // feature (the oldest) and only when that row is claimable, which
  // is what keeps an update from overtaking the insert it depends on
  // and taking a 404. It also decides stale-claim reclamation and the
  // retry backoff, so this drain and the service worker's cannot
  // disagree about any of the three. Rows stranded in 'syncing' by a
  // page that died mid-drain are reclaimed by the same rule; on iOS
  // and Firefox, where Background Sync does not exist, this drain is
  // the only path that will ever free them.
  //
  // Listed as this account: rows another account parked here are not
  // in `all`, so they cannot become heads, cannot be claimed below,
  // and are not in the counts at the end.
  const all = await listQueue(dataCollectionId, currentUserId);
  const todo = queueChainHeads(all, now, claimOpts);
  const result: SyncResult = {
    processed: 0,
    synced: 0,
    failed: 0,
    rejected: 0,
    remaining: 0,
    errors: [],
  };
  for (const record of todo) {
    // Claim atomically. Listing and then writing in two transactions
    // left a window where this drain and the service worker both
    // replayed the same edit; only server-side idempotency hid it.
    // The ownership re-check inside the claim is belt and braces: the
    // row came from an owner-filtered list, but the claim re-reads it,
    // and a row is only ever sent under the account that owns it.
    //
    // From here on only the re-read row is used. `record` is the copy
    // listed before the loop started, and an edit saved since then may
    // have been folded into this row. Sending or writing back `record`
    // would send the old values and drop the newer edit.
    const seen: { preClaim?: QueueRecord } = {};
    const claimed = await claimQueueRow(dataCollectionId, record.id, (row) => {
      const ok =
        isQueueRowOwnedBy(row, currentUserId) &&
        isQueueRowClaimable(row, Date.now(), claimOpts);
      if (ok) seen.preClaim = row;
      return ok;
    });
    if (!claimed || !seen.preClaim) continue; // another drain took it
    const before = seen.preClaim;
    try {
      await replayRecord(claimed, currentUserId);
      // Synced: drop from the queue. There's no archive; once it's on
      // the server the queue row's job is done. (The server-side
      // queue manifest mirror in Tier 4 of the resilience design is
      // a separate beacon, not a reconciliation log.)
      await deleteQueueRecord(claimed.dataCollectionId, claimed.id);
      result.synced += 1;
    } catch (err) {
      const reason =
        err instanceof ReplayFailure ? err.offline : unexpectedReason(err);
      if (err instanceof ReplayUnreachable) {
        // fetch itself threw: the radio is down or we are at the edge
        // of coverage. That is not the row's fault, so it does NOT
        // count as a failure. Counting it would climb the backoff
        // ladder during an outage and then make a worker who has just
        // walked back into signal wait fifteen minutes for data they
        // can see is queued. Restore the pre-claim status and leave
        // the attempt bookkeeping alone.
        await updateQueueRecord({
          ...before,
          // Form attachments that did upload are kept (see
          // uploadPendingInProperties); everything else as it was.
          properties: claimed.properties,
          syncStatus: before.syncStatus === 'failed' ? 'failed' : 'pending',
          // The request may have landed with only the answer lost.
          mayHaveReachedServer: true,
        });
        result.failed += 1;
        result.errors.push({
          recordId: claimed.id,
          op: claimed.op,
          layerLabel: claimed.layerKey,
          reason,
          terminal: false,
        });
        result.processed += 1;
        opts.onProgress?.(result.processed, todo.length);
        continue;
      }
      const terminal = err instanceof ReplayRejected;
      await updateQueueRecord({
        ...claimed,
        syncStatus: terminal ? 'rejected' : 'failed',
        mayHaveReachedServer: true,
        failure: reason,
        retryCount: (claimed.retryCount ?? 0) + 1,
        // Stamped so the backoff has something to measure from. The
        // claim already wrote one; re-stamping here keeps the wait
        // anchored to when the attempt finished rather than started.
        lastAttemptAt: new Date().toISOString(),
      });
      if (terminal) result.rejected += 1;
      else result.failed += 1;
      result.errors.push({
        recordId: claimed.id,
        op: claimed.op,
        layerLabel: claimed.layerKey,
        reason,
        terminal,
      });
    }
    result.processed += 1;
    opts.onProgress?.(result.processed, todo.length);
  }
  // Orphaned files: captured against a feature that has no queue row.
  //
  // The obvious way to get one is an ONLINE save. That path writes the
  // feature straight to the API and never touches the queue, so a
  // photo taken during it had nothing to ride along with and would
  // have sat on the device forever. The other way is an online upload
  // that failed after the feature landed. Both mean the feature is on
  // the server already, so the upload is safe to attempt on its own.
  //
  // Deliberately not fatal to the run: these are best-effort, and a
  // failure leaves the file exactly where it was for the next sync.
  // The failure is still REPORTED, though. A photo that never uploads
  // while the sync raises no error leaves a count that never drops
  // and nothing to explain it, so each one lands in `errors` and
  // `failed` as a non-terminal entry carrying the server's reason.
  const orphanErrors = await sweepOrphanedBlobs(dataCollectionId, currentUserId);
  for (const e of orphanErrors) {
    result.failed += 1;
    result.errors.push(e);
  }

  // Re-count what's still queued (in case parallel runs added new
  // pending records during this drain). Rejected rows are reported
  // as their own total rather than folded into `remaining`: nothing
  // automatic will ever clear them. Both counts are this account's;
  // rows parked for somebody else are not "remaining" for this person.
  const stillPending = await listQueueByStatus(
    dataCollectionId,
    'pending',
    currentUserId,
  );
  const stillFailed = await listQueueByStatus(
    dataCollectionId,
    'failed',
    currentUserId,
  );
  const allRejected = await listQueueByStatus(
    dataCollectionId,
    'rejected',
    currentUserId,
  );
  result.remaining = stillPending.length + stillFailed.length;
  result.rejected = allRejected.length;
  return result;
}

/** This account's rows parked by a deterministic server refusal,
 *  oldest first. A row another account parked is theirs to retry or
 *  discard, so it is not offered here. */
export async function listRejected(
  dataCollectionId: string,
  currentUserId: string,
): Promise<QueueRecord[]> {
  const rows = await listQueueByStatus(
    dataCollectionId,
    'rejected',
    currentUserId,
  );
  return rows.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
}

/**
 * Put a rejected row back in line for the next sync. The reason and
 * attempt count are kept so the runtime can still show why it was
 * parked if the server says no again.
 */
export async function retryRejected(record: QueueRecord): Promise<void> {
  if (record.syncStatus !== 'rejected') return;
  await updateQueueRecord({ ...record, syncStatus: 'pending' });
}

/** Drop a rejected row. The edit is gone; nothing reaches the server. */
export async function discardRejected(record: QueueRecord): Promise<void> {
  if (record.syncStatus !== 'rejected') return;
  await deleteQueueRecord(record.dataCollectionId, record.id);
  // Anything captured against this feature goes with it. Without
  // this, discarding a refused capture would leave its photos with no
  // queue row to carry them and no feature to attach to: the orphan
  // sweep would then try to upload them against a feature the server
  // has never seen, forever.
  await deletePendingBlobsForFeature(
    record.dataCollectionId,
    record.dataLayerId,
    record.layerKey,
    record.globalId,
  );
}

/**
 * Replay a single queue record against the live API. Throws on any
 * non-2xx response; the caller (syncQueue) translates a ReplayRejected
 * into a 'rejected' row and anything else into 'failed'.
 *
 * The call shape mirrors what field-runtime's online write path does
 * directly, so behaviour stays consistent regardless of which path
 * the record took. Insert carries the client globalId so a successful
 * server-side write that lost its response doesn't double-create.
 *
 * Updates and deletes dry-run first (`checkOnly=true`) so a conflict
 * or schema refusal parks the row before the real write transfers.
 * LOCKSTEP with public/sw.js `replayFeatureRecord`.
 */
/**
 * The record's properties with any form attachment still pending
 * (a photo or signature answer saved as `{ dataUrl }` while offline)
 * uploaded to storage and swapped for its `{ url, key }` descriptor,
 * so the row stores descriptors, not base64. A network failure here is
 * the radio, not the row (ReplayUnreachable), like replayFetch.
 *
 * Every upload that lands is written back to the queue row at once,
 * before the feature write and even when a later upload fails. The row
 * used to keep its pending shape until the write succeeded, so each
 * failed attempt uploaded the same bytes again under a new key, and a
 * retried update no longer matched what had landed, so the server's
 * echo of this device's own write read as a conflict.
 */
async function uploadPendingInProperties(
  r: QueueRecord,
): Promise<Record<string, unknown>> {
  const before = JSON.stringify(r.properties ?? {});
  const copy = structuredClone(r.properties ?? {});
  try {
    await uploadPendingAttachmentsInResponse(copy);
  } catch (err) {
    await keepUploadedAttachments(r, copy, before);
    if (err instanceof TypeError) {
      throw new ReplayUnreachable(
        err.message
          ? { code: 'sync.networkUnavailableDetail', params: { error: err.message } }
          : { code: 'sync.networkUnavailable' },
      );
    }
    throw err;
  }
  await keepUploadedAttachments(r, copy, before);
  return copy;
}

/** Store the uploaded descriptors on the claimed row (and on `r`, so
 *  the drain's own write-back after a failure carries them too). The
 *  row is claimed while this runs, so no edit can be folded into it. */
async function keepUploadedAttachments(
  r: QueueRecord,
  properties: Record<string, unknown>,
  before: string,
): Promise<void> {
  if (JSON.stringify(properties) === before) return;
  r.properties = structuredClone(properties);
  await updateQueueRecord(r);
}

/** True when a value holds a photo or file captured offline and not yet uploaded. */
function holdsPendingAttachment(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(holdsPendingAttachment);
  const o = node as Record<string, unknown>;
  if (typeof o.dataUrl === 'string' && typeof o.url !== 'string') return true;
  return Object.values(o).some(holdsPendingAttachment);
}

/** A top-level list in which every entry is an attachment descriptor (uploaded or still pending). */
function isAttachmentList(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    v.every(
      (i) =>
        i !== null &&
        typeof i === 'object' &&
        !Array.isArray(i) &&
        (typeof (i as Record<string, unknown>).dataUrl === 'string' ||
          typeof (i as Record<string, unknown>).url === 'string'),
    )
  );
}

/**
 * When the portal takes a record's photos after the record (it says so in
 * its field-access answer) and the row has photo answers still to upload,
 * the answers are split off: `base` is what goes in the insert, `photos`
 * follows. Null means the old order (photos first), including when the
 * portal cannot be asked.
 */
async function splitPhotosForRecordFirst(
  r: QueueRecord,
): Promise<{ base: Record<string, unknown>; photos: Record<string, unknown> } | null> {
  const props = r.properties ?? {};
  const keys = Object.keys(props).filter(
    (k) => !k.startsWith('_') && holdsPendingAttachment(props[k]),
  );
  if (keys.length === 0) return null;
  // Only a plain list of photo descriptors can follow the record. A pending
  // file anywhere else (a repeat group's entry, a single signature) sends the
  // whole record photos first, as before.
  if (!keys.every((k) => isAttachmentList(props[k]))) return null;
  try {
    const res = await fetch(
      `/api/portal/items/${encodeURIComponent(r.dataCollectionId)}/field-access`,
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { photosAfterRecord?: boolean };
    if (body.photosAfterRecord !== true) return null;
  } catch {
    return null;
  }
  const base = structuredClone(props);
  const photos: Record<string, unknown> = {};
  for (const k of keys) {
    photos[k] = structuredClone(props[k]);
    delete base[k];
  }
  return { base, photos };
}

/** Park the photos of a record that has landed as their own update row, so
 *  they are never lost and never block anything. Not foldable. */
async function keepPhotosForLater(
  r: QueueRecord,
  photos: Record<string, unknown>,
): Promise<void> {
  const {
    failure: _failure,
    retryCount: _retryCount,
    lastAttemptAt: _lastAttemptAt,
    baseObservationId: _base,
    ...rest
  } = r;
  void _failure; void _retryCount; void _lastAttemptAt; void _base;
  await updateQueueRecord({
    ...rest,
    id: newUuid(),
    op: 'update',
    geometry: null,
    properties: photos,
    syncStatus: 'pending',
    mayHaveReachedServer: true,
    photosOnly: true,
  });

}

/** After the record landed: upload the photos and add them to it. A failure
 *  of any kind leaves them as a row of their own for the next drain. If the
 *  page dies between the portal taking the photos and this row being deleted,
 *  the next drain adds them again; the portal appends by key, so nothing is
 *  duplicated. */
async function sendPhotosAfterRecord(
  r: QueueRecord,
  photos: Record<string, unknown>,
): Promise<void> {
  const copy = structuredClone(photos);
  try {
    await uploadPendingAttachmentsInResponse(copy);
    const res = await fetch(
      `/api/portal/items/${r.dataLayerId}/layers/${encodeURIComponent(r.layerKey)}/features/${r.globalId}/photos`,
      {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'x-data-collection-id': r.dataCollectionId,
        },
        body: JSON.stringify({ answers: copy }),
      },
    );
    if (res.ok) return;
    await keepPhotosForLater(r, copy);
  } catch {
    await keepPhotosForLater(r, copy);
  }
}

/** Replay of a photos-only row: upload what is still on the device, then add
 *  the photos to the record. A missing record parks the row (kept, shown). */
async function replayPhotosOnly(r: QueueRecord, layerPath: string): Promise<void> {
  const answers = await uploadPendingInProperties(r);
  const res = await replayFetch(`${layerPath}/${r.globalId}/photos`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      'x-data-collection-id': r.dataCollectionId,
    },
    body: JSON.stringify({ answers }),
  });
  await throwIfNotOk(res, 'feature', r.op);
}

async function replayRecord(
  r: QueueRecord,
  currentUserId: string,
): Promise<void> {
  const layerPath = `/api/portal/items/${r.dataLayerId}/layers/${encodeURIComponent(
    r.layerKey,
  )}/features`;
  if (r.photosOnly) {
    await replayPhotosOnly(r, layerPath);
    return;
  }
  if (r.op === 'insert') {
    // The record goes first when the portal can take photos afterwards, so
    // a photo that will not upload cannot keep the record off the server.
    const split = await splitPhotosForRecordFirst(r);
    const post = (properties: Record<string, unknown>) =>
      replayFetch(layerPath, {
        method: 'POST',
        // Same header the online add sends. It is what tells the API to
        // notify the deployment owner that a feature landed; without it
        // offline captures were never announced. The API only notifies
        // for rows it actually wrote, so a retried POST does not repeat.
        headers: {
          'content-type': 'application/json',
          'x-data-collection-id': r.dataCollectionId,
        },
        // POST has no checkOnly on the API; creates go straight through.
        body: JSON.stringify({
          features: [{ globalId: r.globalId, geometry: r.geometry, properties }],
        }),
      });
    let res = await post(split ? split.base : await uploadPendingInProperties(r));
    let recordFirst = split !== null;
    if (split && (res.status === 400 || res.status === 422)) {
      // A required photo question: the record is not valid without its
      // photo, so this one goes the old way, photos first.
      recordFirst = false;
      res = await post(await uploadPendingInProperties(r));
    }
    await throwIfNotOk(res, 'feature', r.op);
    if (split && recordFirst) await sendPhotosAfterRecord(r, split.photos);
    // The feature exists now, so anything captured against it can go.
    await uploadPendingBlobsForFeature(r, currentUserId);
    return;
  }
  if (r.op === 'update') {
    const properties = await uploadPendingInProperties(r);
    const patchBody: Record<string, unknown> = {
      properties,
      ...(r.geometry !== null ? { geometry: r.geometry } : {}),
      ...(r.baseObservationId ? { baseObservationId: r.baseObservationId } : {}),
    };
    const echo = { op: 'update' as const, geometry: r.geometry, properties };
    const checked = await checkOnlyFeatureWrite(
      `${layerPath}/${r.globalId}`,
      'PATCH',
      patchBody,
      r.op,
      r.dataCollectionId,
      echo,
    );
    if (checked.kind === 'echo') {
      // Our own earlier write already landed; nothing to send. Its
      // head is the base our later edits of this feature were made on.
      if (checked.head) await rebaseFeatureHead(r, checked.head).catch(() => {});
      await uploadPendingBlobsForFeature(r, currentUserId);
      return;
    }
    const res = await replayFetch(`${layerPath}/${r.globalId}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-data-collection-id': r.dataCollectionId,
      },
      body: JSON.stringify(patchBody),
    });
    const echoed = await echoConflict(res, echo);
    if (echoed) {
      if (echoed.head) await rebaseFeatureHead(r, echoed.head).catch(() => {});
      await uploadPendingBlobsForFeature(r, currentUserId);
      return;
    }
    await throwIfNotOk(res, 'feature', r.op);
    await rebaseAfterUpdate(r, res);
    // An edit can carry new photos too: the collector opens a record
    // they captured earlier and adds the shot they could not get on
    // the first visit.
    await uploadPendingBlobsForFeature(r, currentUserId);
    return;
  }
  if (r.op === 'delete') {
    const deleteBody: Record<string, unknown> = r.baseObservationId
      ? { baseObservationId: r.baseObservationId }
      : {};
    await checkOnlyFeatureWrite(
      `${layerPath}/${r.globalId}`,
      'DELETE',
      deleteBody,
      r.op,
      r.dataCollectionId,
    );
    const res = await replayFetch(`${layerPath}/${r.globalId}`, {
      method: 'DELETE',
      headers: {
        // The deployment's own-edit window applies to a delete too.
        'x-data-collection-id': r.dataCollectionId,
        ...(r.baseObservationId ? { 'content-type': 'application/json' } : {}),
      },
      ...(r.baseObservationId ? { body: JSON.stringify(deleteBody) } : {}),
    });
    // A 404 here is classified as done by replayOutcomeForStatus: the
    // feature is already gone server-side (perhaps because a prior
    // sync succeeded but its response was lost).
    await throwIfNotOk(res, 'feature', r.op);
    // The feature is gone, so its captured files have nowhere to be
    // attached. Dropping them is the only option that does not leak
    // the largest rows in the database forever.
    await deletePendingBlobsForFeature(
      r.dataCollectionId,
      r.dataLayerId,
      r.layerKey,
      r.globalId,
    );
    return;
  }
  // Unknown op (the type union is exhausted above, so only a row
  // written by a newer client could get here). Park it: retrying
  // cannot teach this build a new op.
  throw new ReplayRejected({
    code: 'sync.unknownOp',
    params: { op: String((r as { op: string }).op) },
  });
}

/**
 * Dry-run a feature update or delete. Same path and body as the real
 * write, plus `checkOnly: true`. A refusal throws the same way as a
 * real write would, so the drain parks the row and never transfers.
 */
async function checkOnlyFeatureWrite(
  url: string,
  method: 'PATCH' | 'DELETE',
  body: Record<string, unknown>,
  op: 'update' | 'delete',
  dataCollectionId: string,
  echo?: { op: 'update'; geometry: unknown; properties: Record<string, unknown> },
): Promise<{ kind: 'ok' } | { kind: 'echo'; head: string | null }> {
  const res = await replayFetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      // The dry run is refused outside the own-edit window, the same
      // as the real write, so a parked row never transfers.
      'x-data-collection-id': dataCollectionId,
    },
    body: JSON.stringify({ ...body, checkOnly: true }),
  });
  const echoed = echo ? await echoConflict(res, echo) : null;
  if (echoed) return { kind: 'echo', head: echoed.head };
  await throwIfNotOk(res, 'feature', op);
  return { kind: 'ok' };
}

/**
 * When `res` is a 409 whose `current` feature already holds the queued
 * update (this device's own earlier write, whose response was lost),
 * the head that write left, or null when the body has none. Null when
 * it is anything else. Reads a clone so a real conflict can still be
 * reported.
 */
export async function echoConflict(
  res: Response,
  edit: { op: 'update'; geometry: unknown; properties: Record<string, unknown> },
): Promise<{ head: string | null } | null> {
  if (res.status !== 409) return null;
  try {
    const body = (await res.clone().json()) as {
      current?: { geometry?: unknown; properties?: Record<string, unknown> } | null;
    };
    if (!isOwnEditEcho(edit, body.current ?? null)) return null;
    const head = body.current?.properties?.['_observation_id'];
    return { head: typeof head === 'string' && head ? head : null };
  } catch {
    return null;
  }
}

/** Move the feature's guard to the head this update just wrote. */
async function rebaseAfterUpdate(r: QueueRecord, res: Response): Promise<void> {
  try {
    const body = (await res.clone().json()) as {
      properties?: { _observation_id?: unknown };
    };
    const head = body.properties?._observation_id;
    if (typeof head === 'string' && head) {
      await rebaseFeatureHead(r, head);
    }
  } catch {
    // A response without a body (older server) leaves the old base;
    // the worst case is a later edit parked as a conflict for review.
  }
}

/**
 * Upload files whose feature has no queue row left.
 *
 * Their feature is necessarily on the server: either it was written
 * directly by the online path, or its queue row already drained. So
 * the attachment endpoint will accept them, and leaving them would
 * mean a record that looks complete on the server while the photo it
 * exists to carry sits on a phone.
 *
 * Failures are isolated per feature and RETURNED, one entry per feature
 * that failed. This runs at the tail of a drain whose real work has
 * already succeeded, so a failed photo must not stop the sweep or
 * abort the other features; the file stays put and the next sync
 * tries again. But it is reported rather than dropped: swallowing it
 * left a pending count that never fell and no reason anywhere.
 *
 * The entries are non-terminal and have an empty `recordId`, because
 * there is no queue row behind them. Anything that acts on a
 * `recordId` must treat '' as "nothing to act on". An unreachable
 * network is reported too, exactly as the main drain reports it
 * (counted as failed, not terminal), so the two paths agree.
 */
async function sweepOrphanedBlobs(
  dataCollectionId: string,
  currentUserId: string,
): Promise<SyncResult['errors']> {
  const errors: SyncResult['errors'] = [];
  let pending: Awaited<ReturnType<typeof listPendingBlobs>>;
  try {
    // This account's files only. A photo another account took is not
    // this session's to upload, whatever state its feature is in.
    pending = await listPendingBlobs(dataCollectionId, currentUserId);
  } catch {
    return errors;
  }
  if (pending.length === 0) return errors;
  // "Has a row" is a fact about the FEATURE, so every owner's rows
  // count: a file whose feature still has a row parked by anyone is
  // not an orphan, and uploading it would hit an attachment endpoint
  // for a feature the server may not have.
  const queued = await listQueueAllOwners(dataCollectionId).catch(() => []);
  const hasRow = new Set(
    queued.map((r) => `${r.dataLayerId} ${r.layerKey} ${r.globalId}`),
  );
  const seen = new Set<string>();
  for (const file of pending) {
    const key = `${file.dataLayerId} ${file.layerKey} ${file.globalId}`;
    if (hasRow.has(key) || seen.has(key)) continue;
    seen.add(key);
    try {
      await uploadPendingBlobsForFeature(
        {
          dataCollectionId: file.dataCollectionId,
          dataLayerId: file.dataLayerId,
          layerKey: file.layerKey,
          globalId: file.globalId,
        },
        currentUserId,
      );
    } catch (err) {
      // Still offline, or the server refused. The file is untouched
      // and stays queued; record why so it can be shown.
      //
      // A 403 on the register step is terminal: the layer has
      // attachments switched off, so the same file gets the same
      // answer on every sync until someone changes the layer. It is
      // flagged for a person rather than treated as a blip, but the
      // file is NOT deleted: re-enabling attachments and syncing again
      // will send it, and discarding it is the collector's call.
      errors.push({
        recordId: '',
        op: 'update',
        layerLabel: file.layerKey,
        reason: replayErrorReason(err),
        terminal:
          err instanceof ReplayRejected &&
          err.step === 'attachment-register' &&
          err.status === 403,
      });
    }
  }
  return errors;
}

export interface FeatureRef {
  dataCollectionId: string;
  dataLayerId: string;
  layerKey: string;
  globalId: string;
}

/**
 * Upload the files captured against a feature, now that the feature
 * itself exists on the server.
 *
 * Three steps per file, the same walk the online uploader does:
 * presign, PUT the bytes straight to object storage, then register
 * the metadata. The API never buffers the bytes.
 *
 * Ordering is the whole point. An attachment endpoint is keyed by
 * feature id, so none of this can run until the insert has replayed;
 * that is why replayRecord calls it after the feature write succeeded,
 * rather than giving files their own queue rows.
 *
 * A file that fails is LEFT IN PLACE and the error propagates. For a
 * queued feature the row goes back to failed and the whole feature is
 * retried; for a feature with no row the caller (the orphan sweep, or
 * the online save) reports it.
 * Losing the photo silently while reporting the record as synced
 * would be the worst available outcome: the record would look
 * complete and be missing the evidence it was collected for.
 *
 * Only this account's files. Another account's photo of the same
 * feature stays where it is until that account signs back in; sending
 * it now would register it under the wrong person.
 */
export async function uploadPendingBlobsForFeature(
  ref: FeatureRef,
  currentUserId: string,
): Promise<void> {
  const pending = await listPendingBlobsForFeature(
    ref.dataCollectionId,
    ref.dataLayerId,
    ref.layerKey,
    ref.globalId,
    currentUserId,
  );
  for (const file of pending) {
    await uploadOneBlob(ref, file);
    // Only after the register call returned 2xx. A blob deleted
    // before that is gone from a device that may have no way back to
    // the subject of the photograph.
    await deletePendingBlob(file.blobId);
  }
}

async function uploadOneBlob(
  ref: FeatureRef,
  file: PendingBlob,
): Promise<void> {
  // The op only affects how a failure is CLASSIFIED, and an
  // attachment failure means the same thing whatever the feature
  // write was, so 'update' stands in for all of them here.
  const op: QueueRecord['op'] = 'update';
  const presignRes = await replayFetch('/api/portal/storage/presign-upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'feature-attachment',
      contentType: file.mimeType || 'application/octet-stream',
      // Declared up front so the server can refuse an over-cap file
      // before minting a URL, and sign the Content-Length into the
      // presigned PUT so the bytes that land cannot exceed the size it
      // validated. Without it the cap below is the only check, and it
      // runs in the client. Read from the Blob, not the row: the row's
      // sizeBytes was written by the capture path and is what the
      // register call reports, but the PUT sends the Blob.
      sizeBytes: file.blob.size,
    }),
  });
  await throwIfNotOk(presignRes, 'attachment-presign', op);
  const presign = (await presignRes.json()) as {
    uploadUrl: string;
    publicUrl: string;
    key: string;
    maxBytes: number;
  };
  if (file.sizeBytes > presign.maxBytes) {
    // Deterministic: the same bytes will be too large forever, so
    // park the row rather than retrying a file the server will never
    // take. The collector can delete it and re-shoot smaller.
    throw new ReplayRejected({
      code: 'sync.fileTooLarge',
      params: {
        fileName: file.fileName,
        sizeMb: (file.sizeBytes / 1024 / 1024).toFixed(1),
        limitMb: (presign.maxBytes / 1024 / 1024).toFixed(0),
      },
    });
  }

  const putRes = await replayFetch(presign.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': file.mimeType || 'application/octet-stream' },
    body: file.blob,
  });
  await throwIfNotOk(putRes, 'attachment-upload', op);

  const registerRes = await replayFetch(
    `/api/portal/items/${ref.dataLayerId}/layers/${encodeURIComponent(
      ref.layerKey,
    )}/features/${ref.globalId}/attachments`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fileName: file.fileName,
        mime: file.mimeType || 'application/octet-stream',
        sizeBytes: file.sizeBytes,
        storageKey: presign.key,
        storageUrl: presign.publicUrl,
      }),
    },
  );
  await throwIfNotOk(registerRes, 'attachment-register', op);
}

/**
 * Which request failed, for the case where the server said nothing
 * useful about why.
 *
 * The three feature ops share one code because the row already records
 * which of them it was. The three attachment steps do not: "the file
 * uploaded but the portal never recorded it" is a different problem
 * from "the upload never started", and that difference is exactly what
 * the person looking at a stuck photo needs.
 */
type ReplayStep =
  | 'feature'
  | 'attachment-presign'
  | 'attachment-upload'
  | 'attachment-register';

function stepFailure(step: ReplayStep, status: number): OfflineMessage {
  switch (step) {
    case 'attachment-presign':
      return { code: 'sync.attachmentPresignFailed', params: { status } };
    case 'attachment-upload':
      return { code: 'sync.attachmentUploadFailed', params: { status } };
    case 'attachment-register':
      return { code: 'sync.attachmentRegisterFailed', params: { status } };
    default:
      return { code: 'sync.requestFailed', params: { status } };
  }
}

async function throwIfNotOk(
  res: Response,
  step: ReplayStep,
  op: QueueRecord['op'],
): Promise<void> {
  // A 403 `org_read_only` (or `org_suspended`) names the org, not the
  // edit: keep the row and retry later.
  const code = res.status === 403 ? await errorCodeOf(res) : null;
  const outcome = replayOutcomeForStatus(res.status, op, code);
  if (outcome === 'done') return;
  // The reason lands on the queue row and on the sync screen. A refused
  // write usually means the schema validator said no, and its sentence
  // names the field; it is carried through as `serverMessage` because
  // the server chose those words and no client can translate them. The
  // raw JSON envelope around it never helped anyone in the field.
  const detail = await parseApiErrorDetail(res);
  let reason: OfflineMessage;
  if (detail.kind === 'message') {
    reason = { code: 'sync.serverRefused', params: { serverMessage: detail.text } };
  } else if (detail.kind === 'body') {
    reason = {
      code: 'sync.serverRefusedWithStatus',
      params: { serverMessage: detail.text, status: res.status },
    };
  } else {
    reason = stepFailure(step, res.status);
  }
  const origin = { step, status: res.status };
  if (outcome === 'rejected') throw new ReplayRejected(reason, origin);
  throw new ReplayFailure(reason, origin);
}

/** The `code` field of a JSON error body, or null. Reads a clone. */
async function errorCodeOf(res: Response): Promise<string | null> {
  try {
    const body: unknown = await res.clone().json();
    const code = (body as { code?: unknown } | null)?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

/**
 * Generate a v4 UUID for the client-side globalId on a queued
 * insert. Same generator as the queue (`newUuid` / `clientUuid`),
 * including on a plain-HTTP NAS address.
 *
 * Exposed here (rather than inline in the runtime) so tests can
 * deterministically stub it and so the queue + runtime use the
 * same generator.
 */
export function newGlobalId(): string {
  return newUuid();
}
