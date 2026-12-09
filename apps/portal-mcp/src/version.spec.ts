// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { readPackageVersion } from './version.js';

const read = (rel: string) =>
  JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
    version: string;
  };

describe('server version', () => {
  it('is read from package.json, not hardcoded', () => {
    assert.equal(readPackageVersion(), read('../package.json').version);
    assert.notEqual(readPackageVersion(), '0.0.0');
  });

  it('is the repo release version', () => {
    // scripts/check-doc-versions.mjs enforces the same thing in CI.
    assert.equal(read('../package.json').version, read('../../../package.json').version);
  });
});
