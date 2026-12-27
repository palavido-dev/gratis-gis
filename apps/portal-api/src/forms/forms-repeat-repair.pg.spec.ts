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
import { randomUUID } from 'node:crypto';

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
      item: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === form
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
          if (layerKey === 'submissions') {
            await admin.query(
              `INSERT INTO ${schema}.observation (scope, entity, kind) VALUES ($1, $2, 'create')`,
              [`data_layer:${layer}:submissions`, i.globalId],
            );
          }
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
      CREATE TABLE ${schema}.observation (scope text NOT NULL, entity uuid NOT NULL, kind text NOT NULL);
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
});
