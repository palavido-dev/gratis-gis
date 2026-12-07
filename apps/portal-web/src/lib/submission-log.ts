// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What this device submitted on a form-only collection, kept for two weeks so the person can see
 * what they already did and reopen it. The queue forgets a record once it is sent, so this is a
 * small separate log (localStorage, per person and collection). The pure functions are tested;
 * the storage helpers never throw, since a private window or a full disk must not break a form.
 */

export interface SubmissionLogEntry {
  featureId: string;
  dataLayerId: string;
  layerKey: string;
  /** Epoch milliseconds. */
  at: number;
}

export const SUBMISSION_LOG_DAYS = 14;
export const SUBMISSION_LOG_MAX = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

export function submissionLogKey(userId: string, dataCollectionId: string): string {
  return `gratisgis:submissions:${userId}:${dataCollectionId}`;
}

/** Drop what is older than the window and keep the newest [SUBMISSION_LOG_MAX], newest first. */
export function pruneLog(entries: SubmissionLogEntry[], now: number): SubmissionLogEntry[] {
  const cutoff = now - SUBMISSION_LOG_DAYS * DAY_MS;
  return entries
    .filter((e) => e.at >= cutoff)
    .sort((a, b) => b.at - a.at)
    .slice(0, SUBMISSION_LOG_MAX);
}

/** [entry] added (a feature already there is replaced), pruned. */
export function addToLog(
  entries: SubmissionLogEntry[],
  entry: SubmissionLogEntry,
  now: number,
): SubmissionLogEntry[] {
  return pruneLog([entry, ...entries.filter((e) => e.featureId !== entry.featureId)], now);
}

/** Two logs combined; for a feature in both, the newer entry wins. Pruned. */
export function mergeLogs(a: SubmissionLogEntry[], b: SubmissionLogEntry[], now: number): SubmissionLogEntry[] {
  const byId = new Map<string, SubmissionLogEntry>();
  for (const e of [...a, ...b]) {
    const cur = byId.get(e.featureId);
    if (!cur || e.at > cur.at) byId.set(e.featureId, e);
  }
  return pruneLog([...byId.values()], now);
}

export function parseLog(text: string | null): SubmissionLogEntry[] {
  if (!text) return [];
  try {
    const raw: unknown = JSON.parse(text);
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (e): e is SubmissionLogEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as SubmissionLogEntry).featureId === 'string' &&
        typeof (e as SubmissionLogEntry).dataLayerId === 'string' &&
        typeof (e as SubmissionLogEntry).layerKey === 'string' &&
        typeof (e as SubmissionLogEntry).at === 'number',
    );
  } catch {
    return [];
  }
}

function localDate(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export interface SubmissionDay {
  /** Local date, `YYYY-MM-DD`. */
  date: string;
  kind: 'today' | 'yesterday' | 'date';
  entries: SubmissionLogEntry[];
}

/** [entries] grouped by local day, newest day first and newest entry first within it. */
export function groupByDay(entries: SubmissionLogEntry[], now: number): SubmissionDay[] {
  const today = localDate(now);
  const t = new Date(now);
  // Calendar yesterday, not now minus 24h, which is an hour off around a DST change.
  const yesterday = localDate(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1, 12).getTime());
  const days = new Map<string, SubmissionLogEntry[]>();
  for (const e of [...entries].sort((a, b) => b.at - a.at)) {
    const key = localDate(e.at);
    days.set(key, [...(days.get(key) ?? []), e]);
  }
  return [...days.entries()].map(([date, list]) => ({
    date,
    kind: date === today ? 'today' : date === yesterday ? 'yesterday' : 'date',
    entries: list,
  }));
}

export function readLog(userId: string, dataCollectionId: string, now: number): SubmissionLogEntry[] {
  try {
    return pruneLog(parseLog(localStorage.getItem(submissionLogKey(userId, dataCollectionId))), now);
  } catch {
    return [];
  }
}

export function writeLog(userId: string, dataCollectionId: string, entries: SubmissionLogEntry[]): void {
  try {
    localStorage.setItem(submissionLogKey(userId, dataCollectionId), JSON.stringify(entries));
  } catch {
    /* storage unavailable: the list is only a convenience */
  }
}
