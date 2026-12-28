// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Offline-first submission queue for the Data Collection runtime
 * (#131). Submissions are persisted to IndexedDB on capture and
 * drained when network returns. Each queued row carries:
 *
 *   - clientId     stable client-generated UUID (idempotency key)
 *   - formId       the form item the response was captured against
 *   - schemaVersion of that form at capture time, so a forward-rolled
 *                  schema can still resolve the submission server-side
 *   - response     the pruned Response object
 *   - capturedAt   ISO timestamp
 *   - status       'queued' | 'sending' | 'sent' | 'failed'
 *   - lastError    last failure reason for the Outbox UI
 *   - attempts     number of send attempts so far
 *   - ownerUserId  the portal account that captured it (absent on rows
 *                  written before ownership, and on anonymous captures)
 *
 * The Phase 1 implementation here keeps the API surface small. We use
 * the browser's native IndexedDB API directly (no `idb` package) so
 * the runtime works without a network round-trip on first paint and
 * doesn't pull in another dep just to wrap promises.
 */

import { isQueueRowOwnedBy } from '@gratis-gis/shared-types';
import { clientUuid } from './uuid';

// LOCKSTEP: public/sw.js duplicates this DB name, the store name, and
// the queued-submission record shape for its Background Sync drain (a
// service worker cannot import TS). Any change here must be mirrored
// there, and vice versa.
const DB_NAME = 'gratisgis-forms';
const DB_VERSION = 1;
const STORE = 'submissions';

export interface QueuedSubmission {
  clientId: string;
  formId: string;
  schemaVersion: number;
  response: Record<string, unknown>;
  capturedAt: string;
  /** Minutes east of UTC where the answer was captured, so the server
   *  evaluates today() in the respondent's time zone. Absent on rows
   *  queued by older builds. */
  utcOffsetMinutes?: number;
  status: 'queued' | 'sending' | 'sent' | 'failed';
  /** Set on a waiting row whose last try was turned away because the
   *  sign-in expired: signing in again will send it. */
  needsSignIn?: boolean;
  /** When the server accepted it. Sent rows are pruned a week later. */
  sentAt?: string;
  lastError?: string;
  attempts: number;
  /**
   * Who captured it, from the device identity at capture time. A row
   * is listed and sent only under that account (isQueueRowOwnedBy), so
   * on a shared device one person's answers are never posted under the
   * next person's session. Additive, so no database version bump: a
   * row without it keeps the pre-ownership behaviour.
   */
  ownerUserId?: string;
}

/**
 * Owner stamped on a response captured while no account was known
 * (nobody signed in, or the identity could not be read). No portal
 * user id can equal it. Such a row is listed so it is not lost, but it
 * is never sent: sending it with whichever session the device holds
 * later would record that person as the respondent, and the form
 * submission endpoint has no anonymous mode to send it under instead.
 */
export const ANONYMOUS_SUBMISSION_OWNER = 'anonymous';

/** True for a row captured without an account (see above). */
export function isAnonymousSubmission(row: { ownerUserId?: string }): boolean {
  return row.ownerUserId === ANONYMOUS_SUBMISSION_OWNER;
}

/**
 * The offset to send with a response, or nothing. Only a whole number
 * of minutes within the range real time zones use (UTC-14 to UTC+14);
 * anything else is left out and the server falls back to its own rule.
 * LOCKSTEP: public/sw.js sends the same way.
 */
export function sendableOffset(row: { utcOffsetMinutes?: unknown }): { utcOffsetMinutes?: number } {
  const n = row.utcOffsetMinutes;
  return typeof n === 'number' && Number.isInteger(n) && Math.abs(n) <= 840
    ? { utcOffsetMinutes: n }
    : {};
}

/** Sent rows are kept this long, then dropped. */
const SENT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A copy of the answers without the device's own bytes (photos and
 * files captured offline are stored as `dataUrl`). Called once the
 * server has accepted the response, so a finished row no longer holds
 * megabytes of images. The uploaded descriptor (name, url, key) stays.
 */
export function withoutLocalBytes<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => withoutLocalBytes(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'dataUrl') continue;
      out[k] = withoutLocalBytes(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Thrown by a sender when the server answered and refused the response
 * (a 4xx with a reason, other than 401, 408 and 429). Only this marks
 * a row 'failed'. The response was not stored, so correcting and
 * resending it cannot make a second one.
 */
export class SendRefused extends Error {}

/**
 * Thrown by a sender when no answer reached us or the answer says
 * "later": the network dropped, the server errored (5xx), asked to
 * slow down (408, 429), or the sign-in expired (401). The row stays
 * waiting and is tried again; the server may already have it, and
 * the same clientId makes the retry harmless.
 */
export class SendRetry extends Error {
  constructor(
    message: string,
    readonly needsSignIn = false,
  ) {
    super(message);
  }
}

/** How to treat the server's HTTP status for a send. */
export function classifySendStatus(status: number): 'ok' | 'signin' | 'retry' | 'refused' {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401) return 'signin';
  if (status >= 500 || status === 408 || status === 429) return 'retry';
  return 'refused';
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB not available'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'clientId' });
        store.createIndex('byForm', 'formId');
        store.createIndex('byStatus', 'status');
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // A newer build asking for a higher version must not be blocked
      // by this cached connection. Close it and let the next call
      // reopen at whatever version is current.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('IndexedDB open failed'));
    };
  });
  return dbPromise;
}

function tx(
  db: IDBDatabase,
  mode: IDBTransactionMode,
): IDBObjectStore {
  return db.transaction(STORE, mode).objectStore(STORE);
}

function genClientId(): string {
  // Idempotency key for a queued submission. clientUuid works on
  // the plain-HTTP address a NAS uses; a direct randomUUID does not.
  return clientUuid();
}

/**
 * Queue a fresh submission. Returns the assigned clientId so the
 * caller can show "saved" feedback before any network attempt.
 */
function buildRow(opts: {
  formId: string;
  schemaVersion: number;
  response: Record<string, unknown>;
  ownerUserId: string | null;
}): QueuedSubmission {
  const row: QueuedSubmission = {
    clientId: genClientId(),
    formId: opts.formId,
    schemaVersion: opts.schemaVersion,
    response: opts.response,
    capturedAt: new Date().toISOString(),
    ...sendableOffset({ utcOffsetMinutes: -new Date().getTimezoneOffset() }),
    status: 'queued',
    attempts: 0,
  };
  row.ownerUserId = opts.ownerUserId || ANONYMOUS_SUBMISSION_OWNER;
  return row;
}

export async function queueSubmission(opts: {
  formId: string;
  schemaVersion: number;
  response: Record<string, unknown>;
  /** The capturing account, or null when none is known; a null owner
   *  is stored as ANONYMOUS_SUBMISSION_OWNER and the row is held. */
  ownerUserId: string | null;
}): Promise<QueuedSubmission> {
  const db = await openDb();
  const row = buildRow(opts);
  await new Promise<void>((resolve, reject) => {
    const r = tx(db, 'readwrite').add(row);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
  });
  return row;
}

/**
 * Queue the corrected copy of a refused response and remove the
 * refused one, in one transaction. The old row is deleted only if it
 * is still 'failed' when the transaction runs; a row something else
 * has taken (sent, or being sent) is left alone, so the corrected copy
 * never races a ghost of the old one.
 */
export async function queueCorrection(opts: {
  formId: string;
  schemaVersion: number;
  response: Record<string, unknown>;
  ownerUserId: string | null;
  /** The clientId of the refused row being replaced. */
  replaces: string;
}): Promise<QueuedSubmission> {
  const db = await openDb();
  const row = buildRow(opts);
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(STORE, 'readwrite');
    const store = t.objectStore(STORE);
    store.add(row);
    const get = store.get(opts.replaces);
    get.onsuccess = () => {
      const old = get.result as QueuedSubmission | undefined;
      if (old && effectiveStatus(old) === 'failed') store.delete(opts.replaces);
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
  return row;
}

async function listAll(): Promise<QueuedSubmission[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const r = tx(db, 'readonly').getAll();
    r.onsuccess = () => resolve((r.result as QueuedSubmission[]) ?? []);
    r.onerror = () => reject(r.error);
  });
}

/** Rows not yet accepted (queued, sending, failed), read through the
 *  status index so finished rows are never loaded. */
async function listPending(): Promise<QueuedSubmission[]> {
  const db = await openDb();
  const index = tx(db, 'readonly').index('byStatus');
  const read = (status: QueuedSubmission['status']) =>
    new Promise<QueuedSubmission[]>((resolve, reject) => {
      const r = index.getAll(status);
      r.onsuccess = () => resolve((r.result as QueuedSubmission[]) ?? []);
      r.onerror = () => reject(r.error);
    });
  const groups = await Promise.all((['queued', 'sending', 'failed'] as const).map(read));
  return groups.flat();
}

/**

 * True for a stored failure that was not a refusal: the reason starts
 * with a 401, 408, 429 or 5xx status (the background sender writes
 * "502 ..."), or is exactly a browser's network error message (older
 * pages stored "Failed to fetch" as a refusal). LOCKSTEP: public/sw.js
 * claims the same rows. Such a row is treated as waiting:
 * it is sent again with its same id and offers no Edit button.
 */
export function failureWasNotARefusal(lastError: string | undefined): boolean {
  const text = (lastError ?? '').trim();
  if (!text) return false;
  // A reason that starts with a status code is decided by the code alone.
  if (/^\d{3}\b/.test(text)) return /^(401|408|429|5\d\d)\b/.test(text);
  // An older page stored the photo upload step's failure as "Upload failed: HTTP 502".
  if (/^upload failed: http \d{3}\b/i.test(text)) return /^upload failed: http (401|408|429|5\d\d)\b/i.test(text);
  // Otherwise only the browsers' own messages for "no answer", whole, so a
  // refusal that happens to mention "timed out" is still a refusal.
  return /^(failed to fetch|networkerror when attempting to fetch resource\.?|load failed|network request failed|the network connection was lost\.?|the internet connection appears to be offline\.?|the request timed out\.?)$/i.test(text);
}

/** 'failed' only for a real refusal; a stored failure that was not one counts as waiting. */
export function effectiveStatus(
  row: Pick<QueuedSubmission, 'status' | 'lastError'>,
): QueuedSubmission['status'] {
  return row.status === 'failed' && failureWasNotARefusal(row.lastError) ? 'queued' : row.status;
}

/**
 * What to tell the person after a send attempt, from the row as it is
 * stored now. A missing row is treated as sent (it was pruned or
 * removed); a row still waiting is "saved on the device", not a
 * failure; a failed row carries the server's reason.
 */
export function outcomeOfRow(
  row: Pick<QueuedSubmission, 'status' | 'lastError' | 'needsSignIn'> | null,
  shorten: (raw: string | undefined) => string = (r) => r ?? '',
): { kind: 'sent' } | { kind: 'saved'; signIn?: boolean } | { kind: 'failed'; reason: string } {
  if (!row || row.status === 'sent') return { kind: 'sent' };
  if (effectiveStatus(row) === 'failed') return { kind: 'failed', reason: shorten(row.lastError) };
  return row.needsSignIn ? { kind: 'saved', signIn: true } : { kind: 'saved' };
}

/** One row by id, or null. */
export async function getQueuedRow(clientId: string): Promise<QueuedSubmission | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const r = tx(db, 'readonly').get(clientId);
    r.onsuccess = () => resolve((r.result as QueuedSubmission | undefined) ?? null);
    r.onerror = () => reject(r.error);
  });
}

/** Queued submissions the given account may see: its own, legacy
 *  rows with no owner, and rows captured without an account (shown so
 *  they are not lost, never sent; see ANONYMOUS_SUBMISSION_OWNER). */
export async function listQueued(
  currentUserId: string | null,
): Promise<QueuedSubmission[]> {
  return (await listPending()).filter(
    (r) => isAnonymousSubmission(r) || isQueueRowOwnedBy(r, currentUserId),
  );
}

/** Queued submissions the given account may send. */
function listSendable(currentUserId: string | null): Promise<QueuedSubmission[]> {
  return listPending().then((rows) =>
    rows.filter(
      (r) => !isAnonymousSubmission(r) && isQueueRowOwnedBy(r, currentUserId),
    ),
  );
}

/** Unsent submissions that belong to `currentUserId` (or to nobody).
 *  The sign-out guard adds these to its unsynced count. */
export async function countUnsentSubmissions(
  currentUserId: string | null,
): Promise<number> {
  return (await listSendable(currentUserId)).filter((r) => r.status !== 'sent')
    .length;
}

function isForeign(row: QueuedSubmission, currentUserId: string): boolean {
  return (
    row.ownerUserId !== undefined &&
    !isAnonymousSubmission(row) &&
    row.ownerUserId !== currentUserId
  );
}

/** Unsent submissions another account left on this device. */
export async function countForeignSubmissions(
  currentUserId: string,
): Promise<number> {
  return (await listPending()).filter((r) => isForeign(r, currentUserId)).length;
}

/** Delete every submission another account left on this device.
 *  Only after the person chose to remove that account's data. */
export async function removeForeignSubmissions(
  currentUserId: string,
): Promise<number> {
  const db = await openDb();
  const foreign = (await listAll()).filter((r) => isForeign(r, currentUserId));
  await Promise.all(foreign.map((r) => del(db, r.clientId)));
  return foreign.filter((r) => r.status !== 'sent').length;
}

export async function markSent(clientId: string): Promise<void> {
  const db = await openDb();
  await update(db, clientId, (row) => {
    const rest: QueuedSubmission = { ...row };
    delete rest.lastError;
    delete rest.needsSignIn;
    return {
      ...rest,
      status: 'sent',
      sentAt: new Date().toISOString(),
      response: withoutLocalBytes(row.response),
    };
  });
}

/** A try that got no answer or a "later": back to waiting, with the reason. */
export async function markWaiting(
  clientId: string,
  error: string,
  needsSignIn: boolean,
): Promise<void> {
  const db = await openDb();
  await update(db, clientId, (row) => {
    const next: QueuedSubmission = {
      ...row,
      status: 'queued',
      lastError: error,
      attempts: row.attempts + 1,
    };
    if (needsSignIn) next.needsSignIn = true;
    else delete next.needsSignIn;
    return next;
  });
}

export async function markFailed(
  clientId: string,
  error: string,
): Promise<void> {
  const db = await openDb();
  await update(db, clientId, (row) => ({
    ...row,
    status: 'failed',
    lastError: error,
    attempts: row.attempts + 1,
  }));
}

/**
 * Replace a queued row's stored answers. Used by the outbox drain to
 * keep the attachments it uploaded on a failed attempt, so a retry
 * does not upload them again.
 */
export async function updateQueuedResponse(
  clientId: string,
  response: Record<string, unknown>,
): Promise<void> {
  const db = await openDb();
  await update(db, clientId, (row) => ({ ...row, response }));
}

/** Drop rows the server accepted more than a week ago. */
export async function pruneSent(now: number = Date.now()): Promise<number> {
  const db = await openDb();
  const sent = await new Promise<QueuedSubmission[]>((resolve, reject) => {
    const r = tx(db, 'readonly').index('byStatus').getAll('sent');
    r.onsuccess = () => resolve((r.result as QueuedSubmission[]) ?? []);
    r.onerror = () => reject(r.error);
  });
  const old = sent.filter((r) => {
    const at = Date.parse(r.sentAt ?? r.capturedAt);
    return Number.isFinite(at) && now - at > SENT_KEEP_MS;
  });
  await Promise.all(old.map((r) => del(db, r.clientId)));
  return old.length;
}

function del(db: IDBDatabase, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = tx(db, 'readwrite').delete(key);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
  });
}

function update(
  db: IDBDatabase,
  key: string,
  patch: (row: QueuedSubmission) => QueuedSubmission,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const store = tx(db, 'readwrite');
    const get = store.get(key);
    get.onsuccess = () => {
      const row = get.result as QueuedSubmission | undefined;
      if (!row) {
        resolve();
        return;
      }
      const next = patch(row);
      const put = store.put(next);
      put.onsuccess = () => resolve();
      put.onerror = () => reject(put.error);
    };
    get.onerror = () => reject(get.error);
  });
}

/**
 * Drain the queued submissions for a given form that belong to
 * `currentUserId`, against the supplied sender. The sender is responsible for authentication; this helper
 * only manages queue state. Errors per row don't abort the drain --
 * the failed row stays queued for the next attempt.
 *
 * A response the server refused is left alone unless `retryRefused` is set
 * (the "Try again" button).
 *
 * Returns counts so the caller can update the UI.
 */
export async function drain(
  formId: string,
  currentUserId: string | null,
  send: (s: QueuedSubmission) => Promise<void>,
  opts: { retryRefused?: boolean } = {},
): Promise<{ sent: number; failed: number; remaining: number }> {
  try {
    await pruneSent();
  } catch {
    /* housekeeping only */
  }
  const all = await listSendable(currentUserId);
  // A response the server really refused is not sent again by itself: it
  // would go back every time the page opens, photos included, and get the
  // same answer. Only an explicit "Try again" (retryRefused) includes it.
  const mine = all.filter(
    (r) =>
      r.formId === formId &&
      r.status !== 'sent' &&
      (opts.retryRefused === true || effectiveStatus(r) !== 'failed'),
  );
  let sent = 0;
  let failed = 0;
  for (const row of mine) {
    try {
      await send(row);
      await markSent(row.clientId);
      sent += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Send failed';
      if (err instanceof SendRefused) {
        await markFailed(row.clientId, msg);
        failed += 1;
      } else {
        // No answer, a server error, a slow-down or an expired sign-in
        // (or something unexpected): not a refusal. Keep it waiting.
        await markWaiting(row.clientId, msg, err instanceof SendRetry && err.needsSignIn);
      }
    }
  }
  return { sent, failed, remaining: mine.length - sent };
}

/** Test hook: drop the cached connection. */
export function resetFormOfflineDbForTests(): void {
  dbPromise = null;
}
