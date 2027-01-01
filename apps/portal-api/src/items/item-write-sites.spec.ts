// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Rule source pins (#1659) are server state: a pin a client sends must never
// reach a data layer's stored data. Every place that writes an item row is
// counted here, like the raw SQL baseline, so a NEW write site fails this
// test until someone has looked at it and added it with the reason it is
// safe: it builds its own data, rebuilds from the stored data (which carries
// the stored pins through), or writes other columns. Create and update in
// ItemsService drop client pins; the org archive importer does too.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const OWN = 'builds its own data; no client data layer';
const STORED = 'rebuilds from the stored data, so stored pins pass through unchanged';
const OTHER = 'writes other columns (bbox, trash, tags), not a layer\'s data';

const WRITE_SITES: Record<string, { count: number; why: string }> = {
  'admin/admin-app-templates.controller.ts': { count: 1, why: OWN },
  'admin/admin-themes.controller.ts': { count: 1, why: OWN },
  'admin/housekeeping-schedule.service.ts': { count: 1, why: OTHER },
  'admin/housekeeping.service.ts': { count: 1, why: OTHER },
  'admin/service-accounts.service.ts': { count: 2, why: 'hands a deleted service account\'s items to a new owner (owner column, plus the provenance stamps a normal owner change writes)' },
  'assistant-create/assistant-create.service.ts': { count: 1, why: OTHER },
  'auth/auth-sync.service.ts': { count: 4, why: OWN },
  'data-layer/attachments.service.ts': { count: 1, why: STORED },
  'data-layer/collector-access-backfill.service.ts': {
    count: 3,
    why: 'sets one key on the stored data with jsonb_set (the rules author); stored pins pass through',
  },
  'data-layer/move-repeat-db.ts': {
    count: 1,
    why: 'only ever turns the repeat flag off on a layer, and takes the item lock; the rest of the stored data, pins included, is copied as it is',
  },
  'data-layer/features.service.ts': { count: 2, why: STORED },
  'data-layer/move-state.controller.ts': { count: 2, why: STORED },
  'data-layer/stamp-layer-source.ts': { count: 1, why: STORED },
  'data-layer/tables.service.ts': { count: 1, why: STORED },
  'derived-layers/cache-refresh.service.ts': { count: 1, why: 'a derived layer, not a data layer' },
  'engine/data-layer.ts': { count: 4, why: STORED },
  'features/features.controller.ts': { count: 1, why: STORED },
  'features/relationships.controller.ts': { count: 4, why: STORED },
  'forms/form-engine-restamp-sql.ts': { count: 1, why: 'sets one key (requiredEngineVersion) of a form, never a data layer' },
  'import-jobs/import-jobs.worker.ts': { count: 1, why: OTHER },
  'ingest/ingest.controller.ts': { count: 2, why: 'stored data plus server-computed stats, and bbox' },
  'items/drawings.service.ts': { count: 1, why: 'a map, not a data layer' },
  'items/items.service.ts': {
    count: 10,
    why: 'create and update drop client pins and stamp fresh ones; the rest write other columns or build their own data',
  },
  'org-archive/archive-importer.ts': { count: 1, why: 'cleanImportedItemData drops pins first' },
  'travel-time-jobs/travel-time-jobs.service.ts': { count: 1, why: OTHER },
};

const WRITE = /\bitem\.(create|createMany|update|updateMany|upsert)\(|UPDATE\s+item(?:\s+\w+)?\s+SET|INSERT\s+INTO\s+item\b/gi;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'testing') walk(p, out);
    } else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

it('every place that writes an item row is one that has been looked at for rule pins', () => {
  const root = join(__dirname, '..');
  const found: Record<string, number> = {};
  for (const f of walk(root)) {
    const n = (readFileSync(f, 'utf8').match(WRITE) ?? []).length;
    if (n > 0) found[f.slice(root.length + 1).replace(/\\/g, '/')] = n;
  }
  const expected = Object.fromEntries(Object.entries(WRITE_SITES).map(([f, v]) => [f, v.count]));
  expect(found).toEqual(expected);
});
