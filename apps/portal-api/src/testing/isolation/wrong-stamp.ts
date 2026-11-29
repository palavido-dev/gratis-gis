// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The wrong-stamp pass (RB-06 revised plan, section 6). Every route is
// called while the database sees an empty third org, whatever org the
// caller really belongs to. A route that still returns a row of a
// locked table reaches it some way the lock does not cover, and goes
// on the allow list with its reason (wrong-stamp-allow.ts).
//
// Two callers, both with the stamp forced to the empty org:
//  - org A reading its own ids (the strong form: the app layer would
//    say yes, so only the lock can say no), GET routes only, because a
//    write here could really remove fixtures a later test needs;
//  - org B with org A's ids, every route kind but the operator's
//    (the form the plan names).

import { randomUUID } from 'node:crypto';

import { PrismaService } from '../../prisma/prisma.service.js';
import { api, type ApiResult, type OrgFixture } from './seed.js';
import { buildRequest, probeOrder, type BuiltRequest, type SuiteState } from './suite.js';
import { WRONG_STAMP_ALLOW } from './wrong-stamp-allow.js';

/** Ids of rows in locked tables that an org's own fixtures hold. */
export function lockedRowIds(o: OrgFixture): string[] {
  const ids = [
    ...o.featureIds,
    ...o.publicFeatureIds,
    ...Object.values(o.jobs),
    o.attachmentId,
    o.attachmentKey,
    o.threadId,
    o.replyId,
    o.drawingId,
    o.snapshotId,
    o.apiKeyId,
    o.mapIconId,
    o.notificationId,
  ];
  return ids.filter((x): x is string => typeof x === 'string' && x.length > 8);
}

function leaked(res: ApiResult, req: BuiltRequest, o: OrgFixture, withSecrets: boolean): string[] {
  const sent = req.path + JSON.stringify(req.body ?? '');
  const marks = withSecrets ? [...o.secrets, ...lockedRowIds(o)] : lockedRowIds(o);
  return marks.filter((m) => res.text.includes(m) && !sent.includes(m));
}

export type WrongStampResult = {
  /** Routes that returned locked data and are not allow-listed. */
  problems: string[];
  /** Routes that returned locked data, with what leaked (the whole list, allowed or not). */
  leaks: Record<string, string[]>;
  calls: number;
};

export async function wrongStampPass(state: SuiteState): Promise<WrongStampResult> {
  const pool = state.app.app.get(PrismaService).tenantPoolForTests();
  if (!pool) throw new Error('wrong-stamp pass needs the multi-mode tenant pool');
  const empty = randomUUID();
  pool.stampOverride = () => ({ orgId: empty, ctx: 'org', userId: '' });
  const leaks: Record<string, string[]> = {};
  let calls = 0;
  try {
    const { A, B } = state.fx;
    for (const [key, entry] of probeOrder()) {
      if (entry.check === 'operator') continue;
      const found = new Set<string>();
      const forms: Array<{ who: OrgFixture; req: BuiltRequest; secrets: boolean }> = [];
      if (key.startsWith('GET ')) {
        forms.push({ who: A, req: buildRequest(key, entry, A, A), secrets: false });
      }
      forms.push({ who: B, req: buildRequest(key, entry, A, B), secrets: true });
      for (const f of forms) {
        let res: ApiResult;
        try {
          res = await api(state.app.baseUrl, f.who.users.admin, f.req.method, f.req.path, f.req.body);
        } catch {
          continue;
        }
        calls += 1;
        for (const m of leaked(res, f.req, A, f.secrets)) found.add(m);
      }
      if (found.size) leaks[key] = [...found].sort();
    }
  } finally {
    pool.stampOverride = undefined;
  }

  const problems: string[] = [];
  for (const [key, what] of Object.entries(leaks)) {
    if (!(key in WRONG_STAMP_ALLOW)) {
      problems.push(`${key}: returned locked data under an empty org stamp: ${what.slice(0, 3).join(', ')}`);
    }
  }
  for (const key of Object.keys(WRONG_STAMP_ALLOW)) {
    if (!(key in leaks)) {
      problems.push(`${key}: is in wrong-stamp-allow.ts but no longer returns locked data. Remove it`);
    }
  }
  return { problems, leaks, calls };
}
