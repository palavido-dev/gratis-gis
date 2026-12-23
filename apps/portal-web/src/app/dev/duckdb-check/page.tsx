// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from 'next/navigation';
import { DuckDbCheck } from './check';

export const dynamic = 'force-dynamic';

/**
 * Test-only page that boots the in-browser DuckDB engine, loads its
 * spatial extension and runs one spatial query, so CI can prove the
 * extension still loads under the page policy of a production build.
 * It has no session and loads no portal data. It 404s unless
 * GRATIS_DUCKDB_CHECK is exactly 1, which only that CI job sets.
 */
export default function DuckDbCheckPage() {
  if (process.env.GRATIS_DUCKDB_CHECK !== '1') notFound();
  return <DuckDbCheck />;
}
