// SPDX-License-Identifier: AGPL-3.0-or-later
// This package is ESM, but dist-lib is CommonJS (portal-api, a CommonJS
// app, imports it). A package.json beside the output says so.
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync(new URL('../dist-lib/', import.meta.url), { recursive: true });
writeFileSync(new URL('../dist-lib/package.json', import.meta.url), '{"type":"commonjs"}\n');
