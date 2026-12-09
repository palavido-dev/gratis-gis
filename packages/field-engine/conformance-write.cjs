// SPDX-License-Identifier: AGPL-3.0-or-later
// Recomputes the `expected` block of every feature conformance case from
// the TypeScript implementation and rewrites
// form-schema/conformance/feature-cases.lock.json. A wrapper only so the
// environment variable is set the same way in PowerShell, cmd and bash.
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');

const jest = join(__dirname, 'node_modules', 'jest', 'bin', 'jest.js');
const r = spawnSync(process.execPath, [jest, 'src/feature-conformance.spec.ts'], {
  cwd: __dirname,
  stdio: 'inherit',
  env: { ...process.env, CONFORMANCE_WRITE: '1' },
});
process.exit(r.status ?? 1);
