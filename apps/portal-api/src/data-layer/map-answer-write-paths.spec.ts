// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Every code path that writes feature rows through the engine, and what it does about map answers
 * (see map-answer-write.ts). A new writer fails this test until it is listed here with a decision, so a new way into
 * a record cannot skip the clean-up unnoticed.
 */
const SRC = join(__dirname, '..');
const WRITES = /\b(writeFeaturesCreate|writeFeaturesCreateIdempotent|writeFeatureUpdate|writeFeaturesUpdate|copyFeaturesCreate)\(/;

const WRITERS: Record<string, 'cleans' | 'skips: restore writes back exactly what was stored' | 'skips: archive import writes back exactly what was exported' | 'engine'> = {
  'data-layer/features.service.ts': 'cleans',
  'assistant-edit/assistant-edit.service.ts': 'cleans',
  'data-layer/restore/restore-apply.service.ts': 'skips: restore writes back exactly what was stored',
  'org-archive/archive-importer.ts': 'skips: archive import writes back exactly what was exported',
  'engine/data-layer.ts': 'engine',
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

/** The text of one method of a class, from its declaration to the next two-space method. */
function method(text: string, name: string): string {
  const at = text.search(new RegExp(`\\n  (async )?${name}\\(`));
  expect(at).toBeGreaterThan(-1);
  const rest = text.slice(at + 1);
  const next = rest.slice(10).search(/\n {2}(private |public |protected )?(async )?[a-zA-Z]+\(/);
  return next < 0 ? rest : rest.slice(0, next + 10);
}

describe('map answer clean-up on every write path', () => {
  it('knows every file that writes feature rows', () => {
    const found = sources(SRC)
      .filter((f) => WRITES.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f).split('\\').join('/'))
      .sort();
    expect(found).toEqual(Object.keys(WRITERS).sort());
  });

  it('cleans in each entry point of the feature service', () => {
    const text = readFileSync(join(SRC, 'data-layer/features.service.ts'), 'utf8');
    for (const name of ['insertFeatures', 'updateFeature', 'bulkInsertFeatures', 'prepareEditBatch']) {
      expect(method(text, name)).toMatch(/cleanMaps(Batch)?\(/);
    }
  });

  it('cleans in the assistant\'s writes, not in its undo', () => {
    const text = readFileSync(join(SRC, 'assistant-edit/assistant-edit.service.ts'), 'utf8');
    expect(text.match(/this\.features\.cleanMaps\(/g)?.length).toBe(3);
    expect(text).toMatch(/assistantUndo: true/);
  });

  it('says in the restore and archive writers that they must not clean', () => {
    // Nothing in them calls the clean-up.
    for (const f of ['data-layer/restore/restore-apply.service.ts', 'org-archive/archive-importer.ts']) {
      expect(readFileSync(join(SRC, f), 'utf8')).not.toMatch(/cleanMaps|cleanMapAnswers/);
    }
  });
});
