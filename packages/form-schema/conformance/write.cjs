// SPDX-License-Identifier: AGPL-3.0-or-later
// Recomputes the `expected` block of every conformance case from the
// TypeScript implementation and rewrites conformance/cases.lock.json.
// A wrapper only so the environment variable is set the same way in
// PowerShell, cmd and bash; the work is in src/conformance.spec.ts and
// src/filter-conformance.spec.ts.
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');

const root = join(__dirname, '..');
const jest = join(root, 'node_modules', 'jest', 'bin', 'jest.js');
const r = spawnSync(process.execPath, [jest, 'src/conformance.spec.ts', 'src/filter-conformance.spec.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CONFORMANCE_WRITE: '1' },
});
process.exit(r.status ?? 1);
