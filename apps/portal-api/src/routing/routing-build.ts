// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The hand-off between portal-worker and the routing container.
 *
 * Both mount one folder. The worker puts the downloaded extracts in
 * `input/` and writes `request.json`; the container's supervisor
 * (infra/routing/supervisor.sh) builds the tiles, appends to
 * `build.log` and keeps `status.json` current. The worker only reads
 * what the supervisor writes, so the two images need no shared code
 * and neither needs the other's tools.
 */
import { open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface RoutingPaths {
  dir: string;
}

export function routingPaths(env: NodeJS.ProcessEnv = process.env): RoutingPaths {
  return { dir: env.ROUTING_DIR?.trim() || '/var/lib/gratis/routing' };
}

export interface BuildRequest {
  /** Changes with every build, so a repeat request is never mistaken for an old one. */
  id: string;
  regions: string[];
  requestedAt: string;
}

export interface BuildStatus {
  requestId: string;
  state: 'building' | 'ready' | 'failed';
  message: string | null;
  /** When the tiles were finished (ISO), on ready. */
  builtAt: string | null;
  tilesBytes: number | null;
}

export async function writeBuildRequest(paths: RoutingPaths, request: BuildRequest): Promise<void> {
  await writeFile(join(paths.dir, 'request.json'), JSON.stringify(request), 'utf8');
}

/** Read status.json. Anything malformed or missing reads as no status. */
export function parseBuildStatus(raw: unknown): BuildStatus | null {
  const v = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
  if (!v || typeof v.requestId !== 'string') return null;
  if (v.state !== 'building' && v.state !== 'ready' && v.state !== 'failed') return null;
  return {
    requestId: v.requestId,
    state: v.state,
    message: typeof v.message === 'string' ? v.message.slice(0, 300) : null,
    builtAt: typeof v.builtAt === 'string' ? v.builtAt : null,
    tilesBytes: typeof v.tilesBytes === 'number' && Number.isFinite(v.tilesBytes) ? v.tilesBytes : null,
  };
}

export async function readBuildStatus(paths: RoutingPaths): Promise<BuildStatus | null> {
  let text: string;
  try {
    text = await readFile(join(paths.dir, 'status.json'), 'utf8');
  } catch {
    return null;
  }
  // Control bytes (colour codes from the build log) are not valid inside a
  // JSON string, so drop them rather than lose the whole answer.
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
  try {
    return parseBuildStatus(JSON.parse(clean));
  } catch {
    // The file is there but unreadable. Say so, so a build does not wait
    // for its full time limit before reporting a failure.
    const requestId = /"requestId"\s*:\s*"([^"]*)"/.exec(clean)?.[1];
    if (!requestId) return null;
    return {
      requestId,
      state: 'failed',
      message: 'The build finished but its status could not be read.',
      builtAt: null,
      tilesBytes: null,
    };
  }
}

/** The last lines of build.log, for the admin page. */
export async function readBuildLog(paths: RoutingPaths, lines: number): Promise<string[]> {
  try {
    // One open file for the size and the read, so the file cannot change between them.
    const handle = await open(join(paths.dir, 'build.log'), 'r');
    let text: string;
    try {
      const size = (await handle.stat()).size;
      // The tail is enough; a build log can run to many megabytes.
      const length = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, size - length);
      text = buf.toString('utf8');
    } finally {
      await handle.close();
    }
    return text
      .split(/\r\n|\r|\n/)
      // eslint-disable-next-line no-control-regex
      .map((l) => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trimEnd())
      .filter((l) => l.length > 0)
      .slice(-lines);
  } catch {
    return [];
  }
}

/** Seconds since the routing container last wrote its heartbeat, or null when it never has. */
export async function heartbeatAgeSeconds(paths: RoutingPaths, now = Date.now()): Promise<number | null> {
  try {
    const at = Number((await readFile(join(paths.dir, 'heartbeat'), 'utf8')).trim());
    return Number.isFinite(at) && at > 0 ? Math.max(0, Math.round(now / 1000 - at)) : null;
  } catch {
    return null;
  }
}

/** The container writes a heartbeat every 5 seconds; this allows for a busy build. */
export const HEARTBEAT_FRESH_SECONDS = 30;
