// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Rule source pins (#1659) are server state: a pin sent by a client must be
// dropped on every path that writes a data layer's data. The paths are:
// create and update in ItemsService (which the app package installer, the AI
// builder, the assistant, the ArcGIS import, templates and version restore
// all call), and the org archive importer. This test names each one, so a
// new direct writer of a data layer's data fails here until it is handled.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = (rel: string): string => readFileSync(join(__dirname, '..', rel), 'utf8');

describe('rule pin write paths', () => {
  const items = src('items/items.service.ts');

  it('create drops a client pin and records fresh ones', () => {
    expect(items).toMatch(/withoutRulePins\(withoutRulesSetBy\(resolvedData\)\)/);
    expect(items).toMatch(/this\.stampPins\(user, user\.id, null, resolvedData\)/);
  });
  it('update ignores a client pin and keeps or re-records the stored ones', () => {
    expect(items).toMatch(/this\.stampPins\(\s*user,\s*item\.ownerId,\s*item\.data \?\? \{\},\s*nextData,\s*opts\.onRuleWarning/);
  });
  it('the archive importer drops pins', () => {
    expect(src('org-archive/archive-item-check.ts')).toMatch(/delete rec\[RULE_PINS_KEY\]/);
  });
  it('version restore, installers and AI tools write through update or create', () => {
    for (const f of [
      'app-package/app-package.service.ts',
      'llm/ai-build.service.ts',
      'assistant-edit/assistant-edit.service.ts',
    ]) {
      expect(src(f)).toMatch(/this\.items\.(create|update)\(/);
      expect(src(f)).not.toMatch(/prisma\.item\.(create|update)\(/);
    }
    expect(items).toMatch(/await this\.update\(\s*user,\s*id,\s*\{ data: snap\.data/);
  });
  it('no other file writes a data layer item with ruleSources', () => {
    // Writers elsewhere only carry the stored pins through; none builds them.
    expect(items.match(/RULE_PINS_KEY|ruleSources/g) ?? []).toEqual([]);
  });
});
