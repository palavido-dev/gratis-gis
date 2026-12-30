// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Prisma } from '@prisma/client';

import { assertFormNotifyLimits } from '../forms/form-notify-limits.js';
import { assertFormPatternsCompile } from '../forms/form-pattern-check.js';
import { stampFormEngineVersion } from '../forms/form-engine-stamp.js';
import { assertNoReservedQuestionIds, assertValidChoiceFilters, withoutRetiredIds } from '../forms/submission-orphans.js';
import { normalizeTileSettingsInData } from '../data-layer/tile-settings.js';
import { assertCurrentDataLayerVersion } from '../features/legacy-feature-tables.js';
import {
  assertItemAssetKey,
  assertRenderSafeData,
  reportTemplateDataOrThrow,
  sanitizeAttributionInData,
} from '../items/items.service.js';
import {
  assertPostgisHostOnSave,
  assertPostgisLayersOnSave,
} from '../postgis-live/postgis-host.js';
import { assertPrintTemplateData } from '../print/print-paper.js';
import { COLLECTOR_ACCESS_SET_BY, COLLECTOR_MAP_LAYERS, LAYER_MARKS } from '../data-layer/collection-provenance.js';
import { withoutEditableSetBy } from '../data-layer/map-editable-stamp.js';
import { RULES_SET_BY } from '../data-layer/layer-rules-provenance.js';
import { RULE_PINS_KEY } from '../data-layer/layer-rule-pins.js';
import { SOURCE_EDITED_BY } from '../scripts/script-provenance.js';
import { ArchiveError } from './archive-format.js';
import { findObjectKeys, walkStrings } from './object-refs.js';

/**
 * The checks an item's data passes when a person saves it, applied to
 * the data an archive carries.
 *
 * An archive is a plain zip, and the checksums in it can be recomputed by
 * whoever wrote it, so item data in an archive is as untrusted as data in
 * a request. This runs the same validators the item write path runs
 * (render safety, storage key prefixes, tile settings, form limits,
 * templates, PostGIS hosts). The ones that need the database, such as
 * "can this person read the item it names", are not repeated: an import
 * is an operator action and its references are remapped to items that
 * are in the same archive.
 *
 * Two server-owned things are set here, never taken from the archive:
 *
 * - A script's record of who last edited its code is dropped. The
 *   scheduler refuses to run code with no such record until the owner
 *   saves the script, so an imported script never runs with its owner's
 *   key before the owner has seen it.
 * - Storage keys that were not uploaded by this import are cleared, so
 *   an item never points at a file it was not given.
 */

type Json = Prisma.InputJsonValue;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function refuse(title: string, err: unknown): never {
  const why = err instanceof Error ? err.message : String(err);
  throw new ArchiveError(
    `The item "${title}" has data that this portal would not accept if someone saved it: ${why}`,
    'unsafe',
  );
}

/** Throws an ArchiveError when the item's data fails the normal save checks. */
export async function checkImportedItem(item: {
  type: string;
  title: string;
  data: unknown;
}): Promise<void> {
  const { type, title, data } = item;
  try {
    assertCurrentDataLayerVersion(type, data);
    assertItemAssetKey(type, data);
    assertRenderSafeData(type, data);
    if (type === 'form') {
      assertNoReservedQuestionIds(data);
      assertValidChoiceFilters(data);
      const stamped = stampFormEngineVersion(data as Json);
      assertFormPatternsCompile(stamped);
      assertFormNotifyLimits(stamped);
    }
    if (type === 'report_template') reportTemplateDataOrThrow(data ?? {});
    if (type === 'print_template') assertPrintTemplateData(data);
    if (type === 'service') {
      await assertPostgisHostOnSave(null, data);
      assertPostgisLayersOnSave(data);
    }
  } catch (err) {
    if (err instanceof ArchiveError) throw err;
    refuse(title, err);
  }
}

/** Remove every storage key not in `uploaded`, returning how many were cleared. */
function clearUnresolvedKeys(
  value: unknown,
  uploaded: ReadonlySet<string>,
): { value: unknown; cleared: number } {
  let cleared = 0;
  const clean = (v: unknown, depth: number): unknown => {
    if (depth > 64) return v;
    if (typeof v === 'string') {
      let out = v;
      for (const key of findObjectKeys(v)) {
        if (uploaded.has(key)) continue;
        cleared += 1;
        out = out.split(key).join('');
      }
      return out;
    }
    if (Array.isArray(v)) return v.map((x) => clean(x, depth + 1));
    const rec = asRecord(v);
    if (rec) {
      return Object.fromEntries(Object.entries(rec).map(([k, x]) => [k, clean(x, depth + 1)]));
    }
    return v;
  };
  return { value: clean(value, 0), cleared };
}

/**
 * The data to store for an imported item, after its ids and keys have
 * been rewritten to the new ones. `uploaded` is every key this import
 * stored.
 */
/**
 * A layer's copy point names a version counter and an attachment counter of the install it was written
 * on. On another install those numbers mean nothing, and a stale one could make a guarded replace think
 * the layer was or was not edited. Drop it, and the older source fields that played the same part, so an
 * imported layer reads as "no copy recorded" and can only be replaced by a person who says so.
 */
function dropCopyPoints(rec: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(rec.layers)) return rec;
  const layers = rec.layers.map((l) => {
    const layer = asRecord(l);
    if (!layer) return l;
    const out = { ...layer };
    delete out.copyPoint;
    // A move's state belongs to the install that ran it; an imported layer starts with none.
    delete out.moveState;
    delete out.moveRepeat;
    const source = asRecord(out.source);
    if (source) {
      const src = { ...source };
      delete src.copySyncVersion;
      delete src.copiedAt;
      out.source = src;
    }
    return out;
  });
  return { ...rec, layers };
}

export function cleanImportedItemData(
  item: { type: string; data: unknown },
  uploaded: ReadonlySet<string>,
): { data: Json; clearedKeys: number } {
  const swept = clearUnresolvedKeys(item.data, uploaded);
  let data = swept.value;
  if (item.type === 'data_layer') {
    data = normalizeTileSettingsInData(data);
    // Names a user of the source install and is server state: drop it.
    const rec = { ...(asRecord(data) ?? {}) };
    delete rec[RULES_SET_BY];
    // Pins name items of the source install: drop them, the next rules save records new ones.
    delete rec[RULE_PINS_KEY];
    data = dropCopyPoints(rec);
  }
  data = sanitizeAttributionInData(data);
  if (item.type === 'form') data = stampFormEngineVersion(withoutRetiredIds(data) as Json);
  if (item.type === 'script') {
    const rec = { ...(asRecord(data) ?? {}) };
    delete rec[SOURCE_EDITED_BY];
    data = rec;
  }
  // The record of who set a collection's access names a user of the
  // source install and is server state: drop it, so the importing owner's
  // own right on each layer is what the collection can lend.
  // On a map, who ticked each layer's field switch names a user of the source install: drop it.
  if (item.type === 'map') data = withoutEditableSetBy(data) as typeof data;
  if (item.type === 'data_collection') {
    const rec = { ...(asRecord(data) ?? {}) };
    delete rec[COLLECTOR_ACCESS_SET_BY];
    // An imported collection keeps the rule it was exported with, so it never arrives marked.
    delete rec[LAYER_MARKS];
    delete rec[COLLECTOR_MAP_LAYERS];
    data = rec;
  }
  return { data: data as Json, clearedKeys: swept.cleared };
}

/** Test and tooling helper: every object key named anywhere in `value`. */
export function keysNamedIn(value: unknown): string[] {
  const out: string[] = [];
  walkStrings(value, (s) => out.push(...findObjectKeys(s)));
  return out;
}
