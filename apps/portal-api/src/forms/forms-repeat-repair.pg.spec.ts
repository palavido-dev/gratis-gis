// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A submission's repeat entry rows can fail to write after its parent
 * row is in the layer. The marker column (form_submission.mirrored_at)
 * is what keeps such a submission with the repair pass, through a
 * restart, until every row is there. Runs the real repair query and the
 * real form_submission model against Postgres; the layer writer is a
 * recording stand-in that, like the real one, skips an id it already
 * holds. Skipped unless TEST_DATABASE_URL is set.
 */
import { createHash, randomUUID } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client as PgClient } from 'pg';

import { FormsService } from './forms.service.js';
import type { LeaderElectionService } from '../cron/leader-election.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the repeat repair pg suite would silently skip.',
  );
}

jest.setTimeout(60_000);

/** The id the service derives for a repeat entry row. */
function stableId(parent: string, group: string, index: number): string {
  const h = createHash('sha1').update(`${parent}:${group}:${index}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

d('repeat entry rows repair against Postgres', () => {
  const schema = `gg_repeat_repair_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const org = randomUUID();
  const owner = randomUUID();
  const layer = randomUUID();
  const form = randomUUID();
  let admin: PgClient;
  let client: PrismaClient;

  /** Rows the stand-in layer holds, by sublayer then id. */
  let held: Map<string, Set<string>>;
  let writes: Array<{ layerKey: string; ids: string[] }>;
  let failChildren: boolean;

  const formData = {
    schemaVersion: 1,
    id: form,
    title: 'Inspection',
    linkedLayerId: layer,
    linkedLayerKey: 'submissions',
    questions: [
      { id: 'name', type: 'text', label: 'Name' },
      {
        id: 'checks',
        type: 'group',
        label: 'Checks',
        repeat: {},
        children: [{ id: 'result', type: 'text', label: 'Result' }],
      },
    ],
  };
  const layerData = {
    layers: [
      { id: 'submissions', geometryType: null },
      { id: 'checks', geometryType: null },
    ],
  };

  function service(): FormsService {
    const prisma = {
      $queryRaw: client.$queryRaw.bind(client),
      formSubmission: client.formSubmission,
      organization: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === org ? { id: org, name: 'Test org' } : null,
      },
      item: {
        findFirst: async ({ where }: { where: { id: string; orgId?: string } }) =>
          where.orgId !== undefined && where.orgId !== org
            ? null
            : where.id === form
            ? { id: form, orgId: org, ownerId: owner, type: 'form', data: formData }
            : where.id === layer
              ? { id: layer, orgId: org, ownerId: owner, type: 'data_layer', deletedAt: null, data: layerData }
              : null,
      },
    };
    const features = {
      insertFeatures: async (
        _layer: string,
        layerKey: string,
        inputs: Array<{ globalId: string }>,
      ) => {
        if (layerKey === 'checks' && failChildren) throw new Error('child table unavailable');
        const rows = held.get(layerKey) ?? new Set<string>();
        held.set(layerKey, rows);
        const fresh = inputs.filter((i) => !rows.has(i.globalId));
        for (const i of fresh) {
          rows.add(i.globalId);
          await admin.query(
            `INSERT INTO ${schema}.observation (scope, entity, kind) VALUES ($1, $2, 'create')`,
            [`data_layer:${layer}:${layerKey}`, i.globalId],
          );
        }
        writes.push({ layerKey, ids: fresh.map((i) => i.globalId) });
        return { inserted: fresh.length, deduplicated: inputs.length - fresh.length, globalIds: [], insertedIndices: [] };
      },
    };
    const svc = new FormsService(
      prisma as never,
      {} as never,
      features as never,
      {} as never,
      {} as never,
      {} as never,
      { shouldRun: () => true } as unknown as LeaderElectionService,
    );
    const quiet = (svc as unknown as { log: { warn: () => void; log: () => void } }).log;
    jest.spyOn(quiet, 'warn').mockImplementation(() => undefined);
    jest.spyOn(quiet, 'log').mockImplementation(() => undefined);
    return svc;
  }

  async function addSubmission(opts: { ageDays?: number; withParent?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO ${schema}.form_submission
         (id, form_id, org_id, client_id, schema_version, response, captured_at, created_at)
       VALUES ($1, $2, $3, $4, 1, $5::jsonb, now(), now() - make_interval(days => $6))`,
      [
        id, form, org, `c-${id}`,
        JSON.stringify({ name: 'Site', checks: [{ result: 'a' }, { result: 'b' }] }),
        opts.ageDays ?? 0,
      ],
    );
    if (opts.withParent) {
      held.set('submissions', (held.get('submissions') ?? new Set()).add(id));
      await admin.query(
        `INSERT INTO ${schema}.observation (scope, entity, kind) VALUES ($1, $2, 'create')`,
        [`data_layer:${layer}:submissions`, id],
      );
    }
    return id;
  }

  /** Someone deletes a row from the layer on purpose. */
  async function deleteRow(layerKey: string, id: string): Promise<void> {
    held.get(layerKey)?.delete(id);
    await admin.query(
      `INSERT INTO ${schema}.observation (scope, entity, kind) VALUES ($1, $2, 'delete')`,
      [`data_layer:${layer}:${layerKey}`, id],
    );
  }
  const childIds = (id: string) =>
    [0, 1].map((i) => stableId(id, 'checks', i));

  const markerOf = async (id: string) =>
    (await admin.query(`SELECT mirrored_at FROM ${schema}.form_submission WHERE id = $1`, [id])).rows[0]
      .mirrored_at as Date | null;
  const childCount = () => held.get('checks')?.size ?? 0;

  beforeAll(async () => {
    admin = new PgClient({ connectionString: TEST_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`
      CREATE TABLE ${schema}.item (
        id uuid PRIMARY KEY, org_id uuid NOT NULL,
        data_json jsonb NOT NULL DEFAULT '{}'::jsonb, deleted_at timestamptz
      );
      CREATE TABLE ${schema}.form_submission (
        id uuid PRIMARY KEY, form_id uuid NOT NULL, org_id uuid NOT NULL,
        client_id text NOT NULL, schema_version int NOT NULL, response jsonb NOT NULL,
        submitted_by uuid, captured_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        verified_attachment_keys text[] NOT NULL DEFAULT '{}',
        mirrored_at timestamptz
      );
      CREATE TABLE ${schema}.observation (
        scope text NOT NULL, entity uuid NOT NULL, kind text NOT NULL,
        tx_time timestamptz NOT NULL DEFAULT clock_timestamp()
      );
    `);
    await admin.query(
      `INSERT INTO ${schema}.item (id, org_id, data_json) VALUES ($1, $3, '{}'), ($2, $3, $4::jsonb)`,
      [layer, form, org, JSON.stringify({ linkedLayerId: layer })],
    );
    const url = new URL(TEST_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url.toString(), max: 2 }, { schema }),
    });
  });

  beforeEach(async () => {
    held = new Map();
    writes = [];
    failChildren = false;
    await admin.query(`DELETE FROM ${schema}.form_submission; DELETE FROM ${schema}.observation`);
  });

  afterAll(async () => {
    await client?.$disconnect();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('keeps a submission with the repair pass when its repeat rows failed, across a restart', async () => {
    const id = await addSubmission();
    failChildren = true;

    // First process: the parent row lands, both repeat rows fail.
    const first = service();
    await expect(first.reconcileFormMirrors()).resolves.toBe(0);
    expect(held.get('submissions')?.has(id)).toBe(true);
    expect(childCount()).toBe(0);
    expect(await markerOf(id)).toBeNull();

    // Restart: a new instance has no memory of the failure. The table
    // works again. Only the repeat rows are written; the parent is not.
    failChildren = false;
    writes = [];
    const second = service();
    await expect(second.reconcileFormMirrors()).resolves.toBe(1);
    expect(childCount()).toBe(2);
    expect(writes.filter((w) => w.layerKey === 'submissions')).toEqual([]);
    expect(await markerOf(id)).not.toBeNull();

    // Done: nothing is picked up again.
    writes = [];
    await expect(service().reconcileFormMirrors()).resolves.toBe(0);
    expect(writes).toEqual([]);
  });

  it('restores repeat rows missing from an older submission whose parent exists', async () => {
    const id = await addSubmission({ ageDays: 3, withParent: true });
    expect(await markerOf(id)).toBeNull();
    await expect(service().reconcileFormMirrors()).resolves.toBe(1);
    expect(childCount()).toBe(2);
    expect(await markerOf(id)).not.toBeNull();
  });

  it('writes nothing twice when a submission with every row present is checked once', async () => {
    const id = await addSubmission({ withParent: true });
    const ids = ['a', 'b'].map((_, i) => i);
    void ids;
    await service().reconcileFormMirrors(); // writes the 2 rows
    writes = [];
    await admin.query(`UPDATE ${schema}.form_submission SET mirrored_at = NULL WHERE id = $1`, [id]);
    await expect(service().reconcileFormMirrors()).resolves.toBe(1);
    expect(writes.every((w) => w.ids.length === 0)).toBe(true);
    expect(childCount()).toBe(2);
    expect(await markerOf(id)).not.toBeNull();
  });

  it('leaves a submission older than the repair window alone', async () => {
    const id = await addSubmission({ ageDays: 30, withParent: true });
    await expect(service().reconcileFormMirrors()).resolves.toBe(0);
    expect(childCount()).toBe(0);
    expect(await markerOf(id)).toBeNull();
  });

  it('does not bring back a repeat row that someone deleted on purpose', async () => {
    const id = await addSubmission({ withParent: true });
    const [first, second] = childIds(id);
    // The first row was written, then deleted; the second never was.
    held.set('checks', new Set([first!]));
    await admin.query(
      `INSERT INTO ${schema}.observation (scope, entity, kind) VALUES ($1, $2, 'create')`,
      [`data_layer:${layer}:checks`, first],
    );
    await deleteRow('checks', first!);
    await expect(service().reconcileFormMirrors()).resolves.toBe(1);
    expect(held.get('checks')?.has(first!)).toBe(false);
    expect(held.get('checks')?.has(second!)).toBe(true);
    expect(await markerOf(id)).not.toBeNull();
  });

  it('writes nothing under a parent that was deleted on purpose', async () => {
    const id = await addSubmission({ withParent: true });
    await deleteRow('submissions', id);
    await expect(service().reconcileFormMirrors()).resolves.toBe(0);
    expect(childCount()).toBe(0);
    expect(writes).toEqual([]);
    // Settled: it is not picked up again.
    expect(await markerOf(id)).not.toBeNull();
  });

  describe('operator command (repairRepeatRows)', () => {
    it('counts without writing, then restores only rows that never existed, however old', async () => {
      const old = await addSubmission({ ageDays: 40, withParent: true });
      const [first, second] = childIds(old);
      // The first entry was deleted on purpose; the second never existed.
      held.set('checks', new Set([first!]));
      await admin.query(
        `INSERT INTO ${schema}.observation (scope, entity, kind) VALUES ($1, $2, 'create')`,
        [`data_layer:${layer}:checks`, first],
      );
      await deleteRow('checks', first!);
      const gone = await addSubmission({ ageDays: 40, withParent: true });
      await deleteRow('submissions', gone);

      const dry = await service().repairRepeatRows({ apply: false, orgId: org });
      expect(dry).toMatchObject({ submissionsMissingRows: 1, rowsMissing: 1, rowsWritten: 0, parentDeleted: 1 });
      expect(childCount()).toBe(0);
      expect(await markerOf(old)).toBeNull();

      const done = await service().repairRepeatRows({ apply: true, orgId: org });
      expect(done).toMatchObject({ rowsMissing: 1, rowsWritten: 1, failed: 0 });
      expect([...(held.get('checks') ?? [])]).toEqual([second]);
      expect(await markerOf(old)).not.toBeNull();
      expect(await markerOf(gone)).not.toBeNull();

      // Nothing is left to do.
      await expect(service().repairRepeatRows({ apply: true, orgId: org })).resolves.toMatchObject({
        submissionsChecked: 0,
      });
    });

    it('limits itself to one form when asked and to the days given', async () => {
      await addSubmission({ ageDays: 40, withParent: true });
      await expect(service().repairRepeatRows({ apply: false, orgId: org, days: 10 })).resolves.toMatchObject({
        submissionsChecked: 0,
      });
      await expect(
        service().repairRepeatRows({ apply: false, orgId: org, formId: randomUUID() }),
      ).rejects.toThrow(/not a form of/);
      await expect(service().repairRepeatRows({ apply: false, orgId: org, formId: form })).resolves.toMatchObject({
        submissionsChecked: 1,
        rowsMissing: 2,
      });
    });

    it('stays inside the organization it is given', async () => {
      await addSubmission({ ageDays: 40, withParent: true });
      const other = randomUUID();
      await expect(service().repairRepeatRows({ apply: true, orgId: other })).rejects.toThrow(/No organization/);
      // The same rows, seen from another organization's id that exists, are not touched.
      const lines: string[] = [];
      const out = await service().repairRepeatRows({ apply: false, orgId: org, log: (m) => lines.push(m) });
      expect(lines[0]).toBe(`Organization: Test org (${org})`);
      expect(out.organization).toEqual({ id: org, name: 'Test org' });
      await admin.query(`UPDATE ${schema}.form_submission SET org_id = $1`, [other]);
      await expect(service().repairRepeatRows({ apply: true, orgId: org })).resolves.toMatchObject({
        submissionsChecked: 0,
      });
      expect(childCount()).toBe(0);
      await admin.query(`UPDATE ${schema}.form_submission SET org_id = $1`, [org]);
    });

    it('counts a submission with no main row and pages past rows it cannot finish', async () => {
      const lonely = await addSubmission({ ageDays: 40 });
      const a = await addSubmission({ ageDays: 39, withParent: true });
      const b = await addSubmission({ ageDays: 38, withParent: true });
      const first = await service().repairRepeatRows({ apply: false, orgId: org, max: 2 });
      expect(first).toMatchObject({ submissionsChecked: 2, parentNeverWritten: 1, submissionsMissingRows: 1 });
      expect(first.next).not.toBeNull();
      // Dry-run rows stay unmarked, yet the next run moves on to the rest.
      const second = await service().repairRepeatRows({ apply: false, orgId: org, max: 2, after: first.next! });
      expect(second).toMatchObject({ submissionsChecked: 1, parentNeverWritten: 0, submissionsMissingRows: 1 });
      expect(second.next).toBeNull();
      expect(await markerOf(lonely)).toBeNull();
      void a;
      void b;
      await expect(
        service().repairRepeatRows({ apply: false, orgId: org, after: 'nonsense' }),
      ).rejects.toThrow(/--after/);
    });
  });
});
