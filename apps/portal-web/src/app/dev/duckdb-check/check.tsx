// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';

import { getDuckDb, isSpatialAvailable } from '@/lib/duckdb-wasm';

export function DuckDbCheck() {
  const [result, setResult] = useState('running');
  useEffect(() => {
    const violations: string[] = [];
    document.addEventListener('securitypolicyviolation', (e) =>
      violations.push(`${e.violatedDirective} ${e.blockedURI}`),
    );
    void (async () => {
      try {
        const db = await getDuckDb();
        const conn = await db.connect();
        let area = 'none';
        if (isSpatialAvailable()) {
          const r = await conn.query(
            "SELECT ST_Area(ST_GeomFromText('POLYGON((0 0,4 0,4 3,0 3,0 0))')) AS a",
          );
          area = String(r.toArray()[0].a);
        }
        await conn.close();
        setResult(
          `spatial=${isSpatialAvailable() ? 'yes' : 'no'} area=${area} violations=${violations.length}`,
        );
      } catch (err) {
        setResult(`error=${String(err)}`);
      }
    })();
  }, []);
  return (
    <main className="p-6">
      <h1 className="text-xl font-semibold">DuckDB spatial check</h1>
      <p id="result" data-testid="result">
        {result}
      </p>
    </main>
  );
}
