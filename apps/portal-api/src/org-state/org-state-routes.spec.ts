// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every route that changes state is either refused for a read-only org
// or listed (once) in the isolation route table as allowed. Runs
// without a database.

import { AppModule } from '../app.module.js';
import { discoverRoutes } from '../testing/isolation/route-discovery.js';
import { ALLOWED_WHEN_READ_ONLY } from '../testing/isolation/routes.js';

process.env.DATABASE_URL ??= 'postgresql://u:p@localhost:5432/db?schema=public';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

describe('read-only route classification', () => {
  const routes = discoverRoutes(AppModule);

  it('lists only routes that exist and are not plain reads', () => {
    const byKey = new Map(routes.map((r) => [r.key, r]));
    const bad = Object.keys(ALLOWED_WHEN_READ_ONLY).filter((k) => {
      const r = byKey.get(k);
      return !r || SAFE.has(r.method);
    });
    expect(bad).toEqual([]);
  });

  it('gives every listed route the decorator, and only those', () => {
    const listed = new Set(Object.keys(ALLOWED_WHEN_READ_ONLY));
    const mismatch = routes
      .filter((r) => !SAFE.has(r.method))
      .filter((r) => r.allowWhenReadOnly !== listed.has(r.key))
      .map((r) =>
        listed.has(r.key)
          ? `${r.key} is listed but ${r.controller}#${r.handler} lacks @AllowWhenReadOnly()`
          : `${r.key} has @AllowWhenReadOnly() but is not in ALLOWED_WHEN_READ_ONLY`,
      );
    expect(mismatch).toEqual([]);
  });

  it('gives a reason for every listed route', () => {
    const empty = Object.entries(ALLOWED_WHEN_READ_ONLY).filter(([, why]) => why.length < 10);
    expect(empty).toEqual([]);
  });
});
