// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How a move to GratisGIS sorts the files already on a layer when a copy finishes (plan A2). Pure.

export interface LedgerFile {
  id: string;
  featureId: string;
  fileName: string;
  sizeBytes: number;
  sha256: string | null;
  /** The copy job that uploaded the file, null for a file a person added. */
  copyJobId: string | null;
  createdBy: string;
  createdAt: Date;
}

export interface CleanUpPlan {
  /** Uploaded by an earlier finished copy of this person, on a feature that still exists. Removed only when the add-in names the id. */
  stale: LedgerFile[];
  /** On a feature that is gone, uploaded by a finished copy of this layer by this person. Removed. */
  orphanOwned: LedgerFile[];
  /** On a feature that is gone, and nothing says a copy of this person's uploaded it. Removed only when the person agreed. */
  orphanPersonal: LedgerFile[];
}

/**
 * @param goneFeatureIds features that have files and no live row now (a replace left them behind)
 * @param ownJobs finished guarded copies of this layer by this person, the current one included
 */
export function sortFiles(
  files: readonly LedgerFile[],
  goneFeatureIds: ReadonlySet<string>,
  currentJobId: string,
  ownJobs: ReadonlySet<string>,
): CleanUpPlan {
  const plan: CleanUpPlan = { stale: [], orphanOwned: [], orphanPersonal: [] };
  for (const f of files) {
    const owned = f.copyJobId !== null && ownJobs.has(f.copyJobId);
    if (goneFeatureIds.has(f.featureId)) {
      (owned ? plan.orphanOwned : plan.orphanPersonal).push(f);
    } else if (owned && f.copyJobId !== currentJobId) {
      plan.stale.push(f);
    }
  }
  return plan;
}

/** Most files one clean-up page covers. */
export const CLEAN_UP_PAGE_MAX = 1000;

/** The largest stored file the server hashes when a sha256 is registered with it. */
export const MOVE_HASH_MAX_BYTES = 25 * 1024 * 1024;

/** One step of a layer's move history, as far as the clean-up needs it. */
export interface MoveHistoryStep {
  state: string;
  from: string;
  evidence?: { copyJobId?: string };
}

/**
 * The copy jobs of the move in progress, whoever ran them. A move starts at the last copying step that came from
 * nothing, abandoned or switched back. Files an earlier move uploaded are not part of this one: that copy has
 * been live on the portal since, and people may rely on it. Only the move in progress may have files removed
 * as stale or as its own orphans.
 */
export function currentMoveJobs(history: readonly MoveHistoryStep[], currentCopyJobId: string): Set<string> {
  let start = 0;
  history.forEach((step, i) => {
    if (step.state === 'copying' && (step.from === 'none' || step.from === 'abandoned' || step.from === 'switchedBack')) start = i;
  });
  const jobs = new Set<string>([currentCopyJobId]);
  for (const step of history.slice(start)) if (step.evidence?.copyJobId) jobs.add(step.evidence.copyJobId);
  return jobs;
}

/** What re-reading one stored file found. */
export type StoredFileResult =
  /** The stored bytes hash to the recorded sha256, and the stored size is the recorded size. */
  | 'ok'
  /** The stored bytes hash to something else. */
  | 'mismatch'
  /** The stored size is not the recorded size. The bytes were not hashed. */
  | 'size-differs'
  /** No object is stored under the file's key. */
  | 'missing'
  /** The object could not be read (the store refused or the read broke). Not the same as missing. */
  | 'unreadable'
  /** No sha256 was recorded for the file (a person added it), so only its existence and size were checked. */
  | 'no-recorded-hash'
  /** Over the size the server hashes. Existence and size were checked, the bytes were not. */
  | 'too-big';

export interface StoredFileCheck {
  id: string;
  featureId: string;
  fileName: string;
  /** The size and sha256 the layer's row records. */
  recordedSizeBytes: number;
  recordedSha256: string | null;
  /** What was found in storage. Null when it was not read (missing, unreadable, too big, size differs for the hash). */
  actualSizeBytes: number | null;
  actualSha256: string | null;
  result: StoredFileResult;
  /** When this file was read, ISO 8601. */
  readAt: string;
}

/** Most files in one call, and the most stored bytes one call reads. A big layer is checked in many calls, never one long one. */
export const VERIFY_PAGE_DEFAULT = 20;
export const VERIFY_PAGE_MAX = 50;
export const VERIFY_BYTES_PER_CALL = 100 * 1024 * 1024;
/** After this long a call starts no new file (it hands back a cursor), and a file whose read shows no progress for the stall time is given up. */
export const VERIFY_DEADLINE_MS = 60_000;
export const VERIFY_STALL_MS = 30_000;

/** Only a file read in full that matches counts as confirmed. Anything else is a reason to say the files were not confirmed. */
export function storedFilesConfirmed(results: readonly StoredFileCheck[]): boolean {
  return results.every((r) => r.result === 'ok');
}
