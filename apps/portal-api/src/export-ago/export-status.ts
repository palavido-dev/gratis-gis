// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';

import type { EntryStatus, ExportSelection, MapRow } from './export-runner.js';

/** Hash of a list of parts, so "changed since it was sent" is one comparison. */
export function sha(parts: Array<string | number>): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(String(p)).update('\u0000');
  return h.digest('hex');
}

/** Where one thing stands against what an earlier run sent. */
export function statusFor(
  existing: MapRow | null,
  fingerprint: string,
  onChanged: ExportSelection['onChanged'],
  targetStillThere: boolean,
): EntryStatus {
  if (!existing || !targetStillThere) return 'create';
  if (existing.state === 'creating') return 'resume';
  if (existing.fingerprint === fingerprint) return 'unchanged';
  return onChanged === 'replace' ? 'changed_replace' : 'changed_skip';
}
