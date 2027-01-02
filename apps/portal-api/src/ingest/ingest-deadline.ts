// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException, HttpStatus, Logger } from '@nestjs/common';

const log = new Logger('IngestDeadline');

/** The longest a file may take to be read and probed before the request is given up: 15 minutes unless GG_INGEST_PROBE_TIMEOUT_MS says otherwise. */
export function ingestProbeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.GG_INGEST_PROBE_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 15 * 60 * 1000;
}

export class IngestTimeoutException extends HttpException {
  constructor(seconds: number) {
    super(
      `Reading that file took longer than ${Math.round(seconds)} seconds, so it was stopped. Try a smaller file or split it, then try again.`,
      HttpStatus.REQUEST_TIMEOUT,
    );
  }
}

/**
 * Stop waiting for `work` when `ms` have passed or `signal` fires (the caller went away), so the request ends, its slot
 * is given back and its staged file is dropped. GDAL runs in worker threads of this process and cannot be killed from
 * here: a read that is truly stuck keeps its thread until the process restarts, but it no longer keeps a slot, and the
 * log says which file it was. `work` is never cut short while it is making progress inside the limit.
 */
export async function withIngestDeadline<T>(
  work: Promise<T>,
  opts: { ms?: number | undefined; signal?: AbortSignal | undefined; what: string },
): Promise<T> {
  const ms = opts.ms ?? ingestProbeTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      log.warn(`${opts.what} is still running after ${Math.round(ms / 1000)}s; the request is given up and its slot released.`);
      reject(new IngestTimeoutException(ms / 1000));
    }, ms);
    if (opts.signal) {
      onAbort = () => {
        log.warn(`${opts.what}: the caller went away, so the request is given up and its slot released.`);
        reject(new HttpException('The upload was cancelled.', HttpStatus.REQUEST_TIMEOUT));
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  // If the limit wins, the work may still fail later. That failure is expected and must not surface as an unhandled rejection.
  work.catch(() => {});
  try {
    return await Promise.race([work, stopped]);
  } finally {
    if (timer) clearTimeout(timer);
    if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort);
  }
}

/** An AbortSignal that fires when the response closes before it was finished: the caller disconnected. */
export function abortWhenCallerLeaves(req: object): AbortSignal | undefined {
  const res = (req as { res?: { once?: (e: string, f: () => void) => void; writableFinished?: boolean } }).res;
  if (!res || typeof res.once !== 'function') return undefined;
  const ctl = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) ctl.abort();
  });
  return ctl.signal;
}
