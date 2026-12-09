// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * This package's version, read from its package.json so the server
 * info, the user agent and the release stay one number. The path
 * resolves from both `src/` (tsx) and `dist/` (built).
 */
export function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    // Only a plain semver string is used: the value ends up in the
    // user agent of every portal request, so nothing else may pass.
    return typeof v === 'string' && SEMVER.test(v) ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
