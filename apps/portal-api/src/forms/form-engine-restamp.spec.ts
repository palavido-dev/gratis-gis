// SPDX-License-Identifier: AGPL-3.0-or-later
import { ENGINE_VERSION } from '@gratis-gis/form-schema';

import { stampFormEngineVersion } from './form-engine-stamp.js';
import { FORM_ENGINE_RESTAMP_DONE, restampForms, restampOnce, type RestampDb } from './form-engine-restamp.js';

type Row = { id: string; data: unknown };

function fixture(rows: Row[], marker?: { engineVersion: number }) {
  const settings = new Map<string, unknown>(marker ? [[FORM_ENGINE_RESTAMP_DONE, marker]] : []);
  const updates: Array<{ id: string; data: unknown }> = [];
  const prisma = {
    item: {
      findMany: jest.fn(async (args: { cursor?: { id: string }; skip?: number; take: number }) => {
        const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
        const start = args.cursor ? sorted.findIndex((r) => r.id === args.cursor!.id) + (args.skip ?? 0) : 0;
        return sorted.slice(start, start + args.take);
      }),
      update: jest.fn(async (args: { where: { id: string }; data: { data: unknown } }) => {
        updates.push({ id: args.where.id, data: args.data.data });
        const row = rows.find((r) => r.id === args.where.id);
        if (row) row.data = args.data.data;
        return { id: args.where.id };
      }),
    },
    systemSetting: {
      findFirst: jest.fn(async (args: { where: { key: string } }) => {
        return settings.has(args.where.key) ? { value: settings.get(args.where.key) } : null;
      }),
      upsert: jest.fn(async (args: { where: { key: string }; create: { value: unknown } }) => {
        settings.set(args.where.key, args.create.value);
      }),
    },
  };
  const db = prisma as unknown as RestampDb;
  const service = { run: () => restampForms(db), bootRun: () => restampOnce(db) };
  return { service, prisma, updates, settings };
}

// A form already stamped as the current rules give it.
const current = (id: string): Row => ({
  id,
  data: stampFormEngineVersion({ schemaVersion: 1, id, title: 'T', questions: [{ id: 'a', type: 'text', label: 'A' }] }),
});

describe('restamping saved forms', () => {
  it('writes the stamp the current rules give to a form saved before them', async () => {
    // A repeat with a minimum needs a newer engine than the stamp this form was saved with.
    const rows: Row[] = [
      {
        id: 'f1',
        data: { schemaVersion: 1, questions: [{ id: 'g', type: 'group', label: 'G', repeat: { min: 1 }, children: [] }], requiredEngineVersion: 1 },
      },
    ];
    const { service, updates } = fixture(rows);
    expect(await service.run()).toBe(1);
    expect((updates[0]!.data as { requiredEngineVersion: number }).requiredEngineVersion).toBeGreaterThan(1);
  });

  it('does not touch a form whose stamp is already right, or one that is not shaped like a form', async () => {
    const rows: Row[] = [current('f1'), { id: 'f2', data: { note: 'no questions' } }];
    const { service, updates } = fixture(rows);
    expect(await service.run()).toBe(0);
    expect(updates).toEqual([]);
  });

  it('is safe to run twice and walks more than one page', async () => {
    const rows: Row[] = Array.from({ length: 450 }, (_, i) => ({
      id: `f${String(i).padStart(4, '0')}`,
      data: { schemaVersion: 1, questions: [{ id: 'g', type: 'group', label: 'G', repeat: { min: 1 }, children: [] }], requiredEngineVersion: 1 },
    }));
    const { service } = fixture(rows);
    expect(await service.run()).toBe(450);
    expect(await service.run()).toBe(0);
  });

  it('runs at boot once per engine version and records it', async () => {
    const rows: Row[] = [
      { id: 'f1', data: { schemaVersion: 1, questions: [{ id: 'g', type: 'group', label: 'G', repeat: { min: 1 }, children: [] }], requiredEngineVersion: 1 } },
    ];
    const { service, settings, prisma } = fixture(rows);
    await service.bootRun();
    expect((settings.get(FORM_ENGINE_RESTAMP_DONE) as { engineVersion: number }).engineVersion).toBe(ENGINE_VERSION);
    const calls = prisma.item.findMany.mock.calls.length;
    await service.bootRun();
    expect(prisma.item.findMany.mock.calls.length).toBe(calls);
  });

  it('runs again when the engine version has moved on', async () => {
    const { service, prisma } = fixture([current('f1')], { engineVersion: ENGINE_VERSION - 1 });
    await service.bootRun();
    expect(prisma.item.findMany).toHaveBeenCalled();
  });
});
