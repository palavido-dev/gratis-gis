// SPDX-License-Identifier: AGPL-3.0-or-later
import { ENGINE_VERSION } from '@gratis-gis/form-schema';
import type { Prisma } from '@prisma/client';

import { stampFormEngineVersion } from './form-engine-stamp.js';

/** Holds the engine version the stamps were last brought up to; the boot job does nothing while it equals the current one. */
export const FORM_ENGINE_RESTAMP_DONE = 'form_engine_stamp.restamped';

/** Forms read and rewritten per page. */
const PAGE = 200;

/** The parts of the database client this needs, so it can be tested without one. */
export interface RestampDb {
  item: {
    findMany(args: {
      where: { type: 'form' };
      select: { id: true; data: true };
      orderBy: { id: 'asc' };
      take: number;
      cursor?: { id: string };
      skip?: number;
    }): Promise<Array<{ id: string; data: unknown }>>;
    update(args: { where: { id: string }; data: { data: Prisma.InputJsonValue }; select: { id: true } }): Promise<unknown>;
  };
  systemSetting: {
    findFirst(args: { where: { key: string } }): Promise<{ value: unknown } | null>;
    upsert(args: {
      where: { key: string };
      create: { key: string; value: Prisma.InputJsonValue };
      update: { value: Prisma.InputJsonValue };
    }): Promise<unknown>;
  };
}

/** Rewrites the stamp of every form whose stamp is not what the current rules give; returns how many changed. */
export async function restampForms(db: RestampDb): Promise<number> {
  let changed = 0;
  let after: string | undefined;
  for (;;) {
    const page = await db.item.findMany({
      where: { type: 'form' },
      select: { id: true, data: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });
    if (page.length === 0) break;
    for (const form of page) {
      const next = stampFormEngineVersion(form.data) as Prisma.InputJsonValue;
      if (JSON.stringify(next) === JSON.stringify(form.data)) continue;
      // Only the derived stamp changes; the form's own edit time is left alone.
      await db.item.update({ where: { id: form.id }, data: { data: next }, select: { id: true } });
      changed += 1;
    }
    after = page[page.length - 1]?.id;
    if (page.length < PAGE) break;
  }
  return changed;
}

/** Runs the restamp unless it already ran for this engine version, and records the version it ran for. Returns the number changed, or null when it was skipped. */
export async function restampOnce(db: RestampDb, engineVersion: number = ENGINE_VERSION): Promise<number | null> {
  const done = await db.systemSetting.findFirst({ where: { key: FORM_ENGINE_RESTAMP_DONE } });
  const ran = (done?.value as { engineVersion?: unknown } | null)?.engineVersion;
  if (typeof ran === 'number' && ran >= engineVersion) return null;
  const changed = await restampForms(db);
  const value = { at: new Date().toISOString(), engineVersion, changed };
  await db.systemSetting.upsert({
    where: { key: FORM_ENGINE_RESTAMP_DONE },
    create: { key: FORM_ENGINE_RESTAMP_DONE, value },
    update: { value },
  });
  return changed;
}
