// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where a download's state lives: files in the import folder itself.
 *
 * The portal runs several API replicas behind one address and they share
 * this folder, so the one running download, its progress, a cancel request
 * and the recent history are all kept here rather than in a replica's
 * memory. Whichever replica a request reaches sees the same thing.
 *
 *  - `.tile-download.lock`: created with the exclusive flag by the replica
 *    that runs the download, and rewritten every few seconds with the job
 *    and a heartbeat. Only one can exist. A lock whose heartbeat is old
 *    belongs to a replica that died, and is cleared.
 *  - `.tile-download.cancel`: any replica writes the job id to ask the
 *    owner to stop. The owner sees it on its next heartbeat.
 *  - `.tile-download-history.json`: the last few finished jobs.
 *
 * All start with a dot, so the import list never shows them.
 */
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { pathInside } from './tile-download-core.js';

export const LOCK_FILE = '.tile-download.lock';
export const CANCEL_FILE = '.tile-download.cancel';
export const HISTORY_FILE = '.tile-download-history.json';
export const HEARTBEAT_MS = 2_000;
/** A lock not refreshed for this long belongs to a replica that is gone. */
export const STALE_MS = 30_000;
export const KEEP_HISTORY = 10;

export interface StatefulJob {
  id: string;
  fileName: string;
  state: string;
  error: string | null;
  finishedAt: string | null;
  heartbeatAt?: string;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Write a file whole or not at all, so a reader never sees half of it. */
async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}

export function isStale(job: StatefulJob, now = Date.now()): boolean {
  const beat = Date.parse(job.heartbeatAt ?? '');
  return !Number.isFinite(beat) || now - beat > STALE_MS;
}

/** Take the lock. False when another download holds a live one. */
export async function tryAcquire<T extends StatefulJob>(dir: string, job: T): Promise<boolean> {
  const path = join(dir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(path, JSON.stringify({ ...job, heartbeatAt: new Date().toISOString() }), { flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const held = await readJson<T>(path);
      // Unreadable can be a lock being written this instant: treat as held.
      if (!held || !isStale(held)) return false;
      await reapStale(dir, held);
    }
  }
  return false;
}

/** The live download, if any. A dead one is cleared and recorded as failed. */
export async function readActive<T extends StatefulJob>(dir: string): Promise<T | null> {
  const held = await readJson<T>(join(dir, LOCK_FILE));
  if (!held) return null;
  if (isStale(held)) {
    await reapStale(dir, held);
    return null;
  }
  return held;
}

async function reapStale<T extends StatefulJob>(dir: string, held: T): Promise<void> {
  // Move the lock aside under a unique name first, so a lock another replica
  // took in the meantime is not deleted by mistake.
  const aside = join(dir, `${LOCK_FILE}.${randomUUID()}.reaped`);
  try {
    await rename(join(dir, LOCK_FILE), aside);
  } catch {
    return; // already gone
  }
  const moved = await readJson<T>(aside);
  if (moved && !isStale(moved)) {
    // It was refreshed or replaced after we looked: put it back if the slot is still free.
    await writeFile(join(dir, LOCK_FILE), JSON.stringify(moved), { flag: 'wx' }).catch(() => undefined);
    await rm(aside, { force: true });
    return;
  }
  await rm(aside, { force: true });
  // A job that already ended keeps its outcome: only a download that was
  // still running when its replica died is recorded as failed.
  const known = (await readHistory<T>(dir)).find((j) => j.id === held.id);
  if (known && known.state !== 'downloading') return;
  try {
    await rm(pathInside(dir, `${held.fileName}.part`), { force: true });
  } catch {
    // A name that is not inside the folder is not ours to remove.
  }
  await appendHistory(dir, {
    ...held,
    state: 'failed',
    error: 'The server stopped during the download. Start it again.',
    finishedAt: new Date().toISOString(),
  });
}

export async function heartbeat<T extends StatefulJob>(dir: string, job: T): Promise<void> {
  await writeAtomic(join(dir, LOCK_FILE), JSON.stringify({ ...job, heartbeatAt: new Date().toISOString() }));
}

export async function release(dir: string): Promise<void> {
  await rm(join(dir, LOCK_FILE), { force: true });
  await rm(join(dir, CANCEL_FILE), { force: true });
}

export async function requestCancel(dir: string, id: string): Promise<void> {
  await writeFile(join(dir, CANCEL_FILE), id);
}

export async function cancelRequested(dir: string, id: string): Promise<boolean> {
  try {
    return (await readFile(join(dir, CANCEL_FILE), 'utf8')).trim() === id;
  } catch {
    return false;
  }
}

export async function readHistory<T extends StatefulJob>(dir: string): Promise<T[]> {
  const list = await readJson<T[]>(join(dir, HISTORY_FILE));
  return Array.isArray(list) ? list : [];
}

export async function appendHistory<T extends StatefulJob>(dir: string, job: T): Promise<void> {
  const list = (await readHistory<T>(dir)).filter((j) => j.id !== job.id);
  list.unshift(job);
  await writeAtomic(join(dir, HISTORY_FILE), JSON.stringify(list.slice(0, KEEP_HISTORY)));
}
