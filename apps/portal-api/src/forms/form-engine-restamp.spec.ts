// SPDX-License-Identifier: AGPL-3.0-or-later
import { ENGINE_VERSION } from '@gratis-gis/form-schema';

import { stampFormEngineVersion } from './form-engine-stamp.js';
import { FORM_ENGINE_RESTAMP_DONE, restampForms, restampOnce, type RestampDb } from './form-engine-restamp.js';

type Row = { id: string; orgId: string; data: Record<string, unknown>; updatedAt: Date };

const OLD_REPEAT = { schemaVersion: 1, questions: [{ id: 'g', type: 'group', label: 'G', repeat: { min: 1 }, children: [] }], requiredEngineVersion: 1 };

/** An in-memory stand-in that applies the same condition as the SQL: the key only, only if the data is unchanged. */
function fixture(rows: Row[], opts: { marker?: { engineVersion: number }; failOn?: Set<string>; saveDuring?: string } = {}) {
  const settings = new Map<string, unknown>(opts.marker ? [[FORM_ENGINE_RESTAMP_DONE, opts.marker]] : []);
  const db: RestampDb = {
    item: {
      findMany: async (args) => {
        const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
        const start = args.cursor ? sorted.findIndex((r) => r.id === args.cursor!.id) + (args.skip ?? 0) : 0;
        // Hand out copies, as a database does.
        return sorted.slice(start, start + args.take).map((r) => ({ id: r.id, orgId: r.orgId, data: JSON.parse(JSON.stringify(r.data)) }));
      },
    },
    setFormStamp: jest.fn(async (id: string, stamp: number, expected: unknown) => {
      if (opts.failOn?.has(id)) throw new Error('write failed');
      const row = rows.find((r) => r.id === id)!;
      if (opts.saveDuring === id) {
        // The author saved after this pass read the form.
        row.data = { ...row.data, title: 'Edited by the author' };
        row.updatedAt = new Date('2030-01-01');
      }
      if (JSON.stringify(row.data) !== JSON.stringify(expected)) return 0;
      row.data = { ...row.data, requiredEngineVersion: stamp };
      return 1;
    }),
    systemSetting: {
      findFirst: async (args) => (settings.has(args.where.key) ? { value: settings.get(args.where.key) } : null),
      upsert: async (args) => {
        settings.set(args.where.key, args.create.value);
      },
    },
  };
  return { db, settings };
}

const row = (id: string, org = 'o1', data: Record<string, unknown> = OLD_REPEAT): Row => ({
  id,
  orgId: org,
  data: JSON.parse(JSON.stringify(data)),
  updatedAt: new Date('2026-01-01'),
});

const current = (id: string): Row =>
  row(id, 'o1', stampFormEngineVersion({ schemaVersion: 1, id, title: 'T', questions: [{ id: 'a', type: 'text', label: 'A' }] }) as Record<string, unknown>);

describe('restamping saved forms', () => {
  it('writes the stamp the current rules give to a form saved before them, and counts it per organization', async () => {
    const rows = [row('f1'), row('f2', 'o2')];
    const { db } = fixture(rows);
    const r = await restampForms(db);
    expect(r).toEqual({ changed: 2, failed: 0, failedIds: [], perOrg: { o1: 1, o2: 1 } });
    expect(rows[0]!.data.requiredEngineVersion).toBeGreaterThan(1);
  });

  it('changes only the stamp and never the form’s edit time', async () => {
    const rows = [row('f1')];
    const before = JSON.parse(JSON.stringify(rows[0]!.data)) as Record<string, unknown>;
    const { db } = fixture(rows);
    await restampForms(db);
    const withoutStamp = (d: Record<string, unknown>) => {
      const copy = { ...d };
      delete copy.requiredEngineVersion;
      return copy;
    };
    expect(withoutStamp(rows[0]!.data)).toEqual(withoutStamp(before));
    expect(rows[0]!.updatedAt).toEqual(new Date('2026-01-01'));
  });

  it('does not overwrite a form an author saved while the pass was reading it', async () => {
    const rows = [row('f1')];
    const { db } = fixture(rows, { saveDuring: 'f1' });
    const r = await restampForms(db);
    expect(rows[0]!.data.title).toBe('Edited by the author');
    expect(rows[0]!.data.requiredEngineVersion).toBe(1);
    expect(r.changed).toBe(0);
    expect(r.failed).toBe(1);
    expect(r.failedIds).toHaveLength(1);
  });

  it('does not touch a form whose stamp is already right, or one that is not shaped like a form', async () => {
    const rows = [current('f1'), row('f2', 'o1', { note: 'no questions' })];
    const { db } = fixture(rows);
    expect(await restampForms(db)).toEqual({ changed: 0, failed: 0, failedIds: [], perOrg: {} });
    expect(db.setFormStamp).not.toHaveBeenCalled();
  });

  it('skips a form that fails and carries on with the rest', async () => {
    const rows = [row('f1'), row('f2'), row('f3')];
    const { db } = fixture(rows, { failOn: new Set(['f2']) });
    const r = await restampForms(db);
    expect(r).toMatchObject({ changed: 2, failed: 1 });
    expect(rows[2]!.data.requiredEngineVersion).toBeGreaterThan(1);
  });

  it('is safe to run twice and walks more than one page', async () => {
    const rows = Array.from({ length: 450 }, (_, i) => row(`f${String(i).padStart(4, '0')}`));
    const { db } = fixture(rows);
    expect((await restampForms(db)).changed).toBe(450);
    expect((await restampForms(db)).changed).toBe(0);
  });
});

describe('the once-per-engine-version run', () => {
  it('records the version it finished for, and then does nothing', async () => {
    const { db, settings } = fixture([row('f1')]);
    expect(await restampOnce(db)).toMatchObject({ changed: 1 });
    expect((settings.get(FORM_ENGINE_RESTAMP_DONE) as { engineVersion: number }).engineVersion).toBe(ENGINE_VERSION);
    expect(await restampOnce(db)).toBeNull();
  });

  it('does not record it while a form is left over, so the next run tries again', async () => {
    const rows = [row('f1'), row('f2')];
    const failing = fixture(rows, { failOn: new Set(['f2']) });
    expect(await restampOnce(failing.db)).toMatchObject({ failed: 1 });
    expect(failing.settings.has(FORM_ENGINE_RESTAMP_DONE)).toBe(false);
    const retry = fixture(rows);
    expect(await restampOnce(retry.db)).toMatchObject({ failed: 0 });
    expect(retry.settings.has(FORM_ENGINE_RESTAMP_DONE)).toBe(true);
  });

  it('runs again when the engine version has moved on', async () => {
    const { db } = fixture([row('f1')], { marker: { engineVersion: ENGINE_VERSION - 1 } });
    expect(await restampOnce(db)).not.toBeNull();
  });
});
