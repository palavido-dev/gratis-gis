// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * System tar wrapper (#47).
 *
 * Replaces the npm `tar` package for the two operations the
 * restore side needs (backups are packed by tar-pack.ts):
 *
 *   1. Extract a gzipped archive into a directory.
 *   2. Pull a single entry's bytes out of an archive (used to peek
 *      at manifest.json without extracting everything).
 *
 * Why shell out: every supported deployment target ships a `tar`
 * binary. The portal-api container is debian-based, the host dev
 * machine is Windows where Win10+ bundles bsdtar at C:\Windows\
 * System32\tar.exe, and macOS / Linux dev shells all have tar.
 * The npm `tar` package was the largest direct dep in portal-api;
 * removing it saves ~110k LOC of dep weight and a routinely-CVE'd
 * surface (six advisories in the last 18 months). The cost is one
 * subprocess fork per archive operation, which is negligible
 * compared to the pg_dump call that lives in the same critical
 * section.
 *
 * Errors are surfaced as Error with the tar binary's stderr text
 * appended so an operator debugging a failed backup gets a useful
 * message ("tar: cannot stat 'postgres/...'") instead of a generic
 * non-zero exit message.
 */

import { spawn } from 'node:child_process';

const TAR_BIN = process.env.TAR_BIN ?? 'tar';

/** Resolve a child-process invocation to a promise. Captures
 *  stderr so failures carry the real reason. */
function runTar(
  args: readonly string[],
  options: { onStdout?: (chunk: Buffer) => void } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(TAR_BIN, args, {
      // Pipe stderr always; pipe stdout only if a consumer wants it.
      // Inheriting stderr would race with parent-process logging and
      // make the captured-stderr error message empty.
      stdio: ['ignore', options.onStdout ? 'pipe' : 'ignore', 'pipe'],
      // Don't pass through env; tar doesn't need to see anything
      // specific. Keeps the subprocess minimal.
      env: {
        PATH: process.env.PATH ?? '',
        // LANG matters: bsdtar / gnutar emit localized error
        // strings if LANG=de_DE.UTF-8 etc. We pin to C so the
        // strings we surface back to the admin are predictable.
        LANG: 'C',
        LC_ALL: 'C',
      },
    });
    let stderr = '';
    // stderr is always piped (see stdio setup above), so the
    // possibly-null shape here is a TS conservatism we can ignore
    // safely. Same for stdout when the caller asked for it.
    // Capped like every other runCommand copy in the repo: only the
    // last 5 lines are ever surfaced, and an uncapped buffer let a
    // chatty tar over a large archive pin memory for output nobody
    // reads. This was the one copy without the cap (2026-08-24
    // review). Keep the TAIL, since tar prints its fatal line last.
    proc.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
      if (stderr.length > 32 * 1024) {
        stderr = `...${stderr.slice(-16 * 1024)}`;
      }
    });
    if (options.onStdout) {
      proc.stdout?.on('data', options.onStdout);
    }
    proc.on('error', (err) => {
      reject(
        new Error(
          `Could not spawn tar (${TAR_BIN}): ${err.message}. ` +
            `Set TAR_BIN to the absolute path of the tar binary if it's not on PATH.`,
        ),
      );
    });
    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const tail = stderr.trim().split('\n').slice(-5).join('\n');
      reject(
        new Error(
          `tar exited ${code} (args=${args.join(' ')})${tail ? `: ${tail}` : ''}`,
        ),
      );
    });
  });
}


/**
 * Extract a gzipped tar archive into `cwd`.
 *
 *   tar -xzf <file> -C <cwd> [members...]
 */
export async function extractTarGz(
  file: string,
  cwd: string,
  /** Only these members (a folder takes everything under it). */
  members: readonly string[] = [],
): Promise<void> {
  await runTar(['-xzf', file, '-C', cwd, ...members]);
}

/** tar's message for a named member the archive does not hold. */
export function isTarMemberMissing(err: unknown): boolean {
  return /not found in archive/i.test(err instanceof Error ? err.message : String(err));
}

let firstMatchFlags: Promise<string[]> | null = null;

/**
 * Flags that make tar stop once it has printed the entry. Without
 * them tar decompresses the whole archive after the manifest (which
 * is written first), and a restore peeks three times. GNU tar (the
 * image) takes --occurrence=1, bsdtar (macOS dev) takes -q.
 */
function stopAfterFirstMatch(): Promise<string[]> {
  firstMatchFlags ??= new Promise((resolve) => {
    let out = '';
    runTar(['--version'], { onStdout: (c) => (out += c.toString()) })
      .then(() =>
        resolve(/GNU tar/.test(out) ? ['--occurrence=1'] : /bsdtar/.test(out) ? ['-q'] : []),
      )
      .catch(() => resolve([]));
  });
  return firstMatchFlags;
}

/**
 * Read one entry's bytes from a gzipped tar archive without
 * extracting the rest. Used to peek at `manifest.json` before we
 * commit to a full restore.
 *
 *   tar -xzOf <file> <entry>     # -O writes to stdout
 *
 * Returns the entry's bytes, or null if the entry isn't present.
 * Both GNU and BSD tar exit with a non-zero status if the entry is
 * missing, but the error message differs; we distinguish "missing"
 * from "real error" by inspecting stderr.
 */
export async function readTarEntry(
  file: string,
  entry: string,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  try {
    await runTar([...(await stopAfterFirstMatch()), '-xzOf', file, entry], {
      onStdout: (c) => {
        chunks.push(c);
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Both tars emit "Not found in archive" (gnu) or
    // "tar: <entry>: Not found in archive" (bsd) when the named
    // entry isn't present. Return null in that case so callers can
    // 404 instead of 500.
    if (/not found in archive/i.test(msg)) return null;
    throw err;
  }
  return Buffer.concat(chunks);
}

/**
 * Stream one entry's bytes out of a gzipped archive without writing
 * anything to disk:
 *
 *   tar -xzOf <file> <entry>
 *
 * `stream` is tar's stdout. `done` settles when tar exits: it rejects
 * on a non-zero exit (a truncated or corrupt archive, or a missing
 * entry), so a consumer must await it as well as reading the stream.
 * `kill` stops tar early.
 */
export function streamTarEntry(
  file: string,
  entry: string,
): { stream: NodeJS.ReadableStream; done: Promise<void>; kill: () => void } {
  const proc = spawn(TAR_BIN, ['-xzOf', file, entry], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '', LANG: 'C', LC_ALL: 'C' },
  });
  let stderr = '';
  proc.stderr.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
    if (stderr.length > 32 * 1024) stderr = `...${stderr.slice(-16 * 1024)}`;
  });
  const done = new Promise<void>((resolve, reject) => {
    proc.on('error', (err) =>
      reject(new Error(`Could not spawn tar (${TAR_BIN}): ${err.message}.`)),
    );
    proc.on('close', (code, signal) => {
      if (code === 0) return resolve();
      const tail = stderr.trim().split('\n').slice(-5).join('\n');
      reject(
        new Error(
          `tar could not read ${entry} from the archive (exit ${code ?? signal})${tail ? `: ${tail}` : ''}`,
        ),
      );
    });
  });
  // The caller may stop reading early; a rejection nobody awaited
  // must not crash the process.
  done.catch(() => undefined);
  return { stream: proc.stdout, done, kill: () => proc.kill('SIGTERM') };
}
