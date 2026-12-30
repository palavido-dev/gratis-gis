// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * A spec file the jest config does not pick up never runs, and nothing says
 * so (a .tsx spec under src/app sat unrun and went stale). This fails when a
 * spec or test file exists that the testMatch globs would skip.
 */
const root = join(__dirname, '..', '..');
const src = join(root, 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(spec|test)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)) out.push(p);
  }
  return out;
}

/** The testMatch globs, read from the config so the two cannot drift apart. */
function patterns(): RegExp[] {
  const cfg = readFileSync(join(root, 'jest.config.cjs'), 'utf8');
  const block = /testMatch:\s*\[([\s\S]*?)\]/.exec(cfg)?.[1] ?? '';
  const globs = [...block.matchAll(/'<rootDir>\/([^']+)'/g)].map((m) => m[1]!);
  return globs.map((g) => {
    const re = g
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\//g, '@@ANYDIR@@')
      .replace(/\*/g, '[^/]*')
      .replace(/@@ANYDIR@@/g, '(?:.*/)?');
    return new RegExp(`^${re}$`);
  });
}

describe('spec files', () => {
  it('are all matched by the jest testMatch, so none sits unrun', () => {
    const pats = patterns();
    expect(pats.length).toBeGreaterThan(0);
    const unmatched = walk(src)
      .map((f) => relative(root, f).split('\\').join('/'))
      .filter((f) => !pats.some((re) => re.test(f)));
    expect(unmatched).toEqual([]);
  });
});
