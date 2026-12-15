// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Layer rules run inside `validateAll` in features.service, which every
// interactive, form, import and applyEdits write reaches. A writer that
// calls `validateFeatureProperties` on its own skips them. This list is
// every such writer today; a new one fails this test until someone
// either routes it through the service or adds it here with the reason.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const KNOWN_GAPS: Record<string, string> = {
  'assistant-edit/row-edits.ts': 'AI assistant row edit plans; refused at plan time on a layer that has rules (assistant-edit.service)',
  'assistant-edit/bulk-calc.ts': 'assistant bulk Calculate Field, map values and update where; refused on a layer that has rules (assistant-edit.service assertRulesAllow)',
  'feed-refresh/feed-runner.ts': 'feed refresh validates the mapped rows itself; the layer rules then run in applyFeedChanges',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

it('every writer that validates a feature itself is either the service or a known gap', () => {
  const root = join(__dirname, '..');
  const callers = walk(root)
    .filter((f) => /\bvalidateFeatureProperties\(/.test(readFileSync(f, 'utf8')))
    .map((f) => f.slice(root.length + 1).replace(/\\/g, '/'))
    .filter((f) => f !== 'data-layer/features.service.ts')
    .sort();
  expect(callers).toEqual(Object.keys(KNOWN_GAPS).sort());
});
