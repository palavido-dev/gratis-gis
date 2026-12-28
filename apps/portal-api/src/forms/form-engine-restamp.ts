// SPDX-License-Identifier: AGPL-3.0-or-later
import { ENGINE_VERSION } from '@gratis-gis/form-schema';
import type { Prisma } from '@prisma/client';

import { stampFormEngineVersion } from './form-engine-stamp.js';

/** Holds the engine version the stamps were last brought up to; the pass does nothing while it equals the current one. */
export const FORM_ENGINE_RESTAMP_DONE = 'form_engine_stamp.restamped';

/** Forms read per page. */
const PAGE = 200;

/** The parts of the database the pass needs, so it can be tested without one. */
export interface RestampDb {
  item: {
    findMany(args: {
      where: { type: 'form' };
      select: { id: true; orgId: true; data: true };
      orderBy: { id: 'asc' };
      take: number;
      cursor?: { id: string };
      skip?: number;
    }): Promise<Array<{ id: string; orgId: string; data: unknown }>>;
  };
  /**
   * Sets only the `requiredEngineVersion` key of a form, and only while the form still holds exactly the `expected` data
   * (so an author's save in between is never overwritten). Leaves the form's edit time alone. Returns the rows changed.
   */
  setFormStamp(id: string, stamp: number, expected: unknown): Promise<number>;
  systemSetting: {
    findFirst(args: { where: { key: string } }): Promise<{ value: unknown } | null>;
    upsert(args: {
      where: { key: string };
      create: { key: string; value: Prisma.InputJsonValue };
      update: { value: Prisma.InputJsonValue };
    }): Promise<unknown>;
  };
}

export interface RestampResult {
  /** Forms whose stamp was rewritten. */
  changed: number;
  /** Forms left for the next try: one that failed to write, or that was saved while the pass was reading it. */
  failed: number;
  /** The ids of the forms counted in `failed` (at most 50), so an operator can look at them. */
  failedIds: string[];
  /** Forms rewritten, by organization. */
  perOrg: Record<string, number>;
}

/**
 * Brings the stamp of every form up to what the current rules give. A form that fails is skipped and counted, never
 * stopping the pass, and only the one key is written, so nothing else about a form (its content, its edit time) moves.
 */
export async function restampForms(db: RestampDb): Promise<RestampResult> {
  const result: RestampResult = { changed: 0, failed: 0, failedIds: [], perOrg: {} };
  let after: string | undefined;
  for (;;) {
    const page = await db.item.findMany({
      where: { type: 'form' },
      select: { id: true, orgId: true, data: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });
    if (page.length === 0) break;
    for (const form of page) {
      try {
        const next = stampFormEngineVersion(form.data) as { requiredEngineVersion?: unknown } | null;
        const stamp = next?.requiredEngineVersion;
        const have = (form.data as { requiredEngineVersion?: unknown } | null)?.requiredEngineVersion;
        if (typeof stamp !== 'number' || stamp === have) continue;
        const rows = await db.setFormStamp(form.id, stamp, form.data);
        if (rows === 0) {
          // Saved by someone while this pass read it: that save stamped it, or the next pass will.
          result.failed += 1;
          if (result.failedIds.length < 50) result.failedIds.push(form.id);
          continue;
        }
        result.changed += 1;
        result.perOrg[form.orgId] = (result.perOrg[form.orgId] ?? 0) + 1;
      } catch {
        result.failed += 1;
        if (result.failedIds.length < 50) result.failedIds.push(form.id);
      }
    }
    after = page[page.length - 1]?.id;
    if (page.length < PAGE) break;
  }
  return result;
}

/**
 * Runs the pass unless it already finished for this engine version. The marker is written only when no form was left
 * for later, so a form that failed is tried again by the next run (the service runs it at boot and daily). Returns null
 * when skipped.
 */
export async function restampOnce(db: RestampDb, engineVersion: number = ENGINE_VERSION): Promise<RestampResult | null> {
  const done = await db.systemSetting.findFirst({ where: { key: FORM_ENGINE_RESTAMP_DONE } });
  const ran = (done?.value as { engineVersion?: unknown } | null)?.engineVersion;
  if (typeof ran === 'number' && ran >= engineVersion) return null;
  const result = await restampForms(db);
  if (result.failed === 0) {
    const value = { at: new Date().toISOString(), engineVersion, changed: result.changed };
    await db.systemSetting.upsert({
      where: { key: FORM_ENGINE_RESTAMP_DONE },
      create: { key: FORM_ENGINE_RESTAMP_DONE, value },
      update: { value },
    });
  }
  return result;
}
