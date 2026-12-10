// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Queries the query tripwire (testing/query-tripwire.ts) is told to
// let through, each with the reason it is safe. An entry that no query
// matches any more fails the suite, so the list only shrinks.

import type { Violation } from '../query-tripwire.js';

export type TripwireAllow = {
  model: string;
  operation: string;
  /** Substring of the call site, `path:line` is too brittle: use the file. */
  file: string;
  reason: string;
};

const PUBLIC_CATALOG =
  "A signed-in caller reading another org's public catalog, feed or page (`?org=` or a host naming the org). The context is the caller's org, the filter names the page's org. The item table's own policy limits such a read to the caller's org plus other orgs' public items (step 6), so an open filter here cannot reach a private row.";

const row = (model: string, operation: string, file: string, reason: string): TripwireAllow => ({
  model,
  operation,
  file,
  reason,
});

export const TRIPWIRE_ALLOW: TripwireAllow[] = [
  row('Item', 'count', 'public/ogc/records-core.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/ogc/records-core.ts', PUBLIC_CATALOG),
  row('Item', 'count', 'public/public-csw.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/public-csw.controller.ts', PUBLIC_CATALOG),
  row('Item', 'count', 'public/public.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/public.controller.ts', PUBLIC_CATALOG),
  row('Item', 'count', 'public/open-data.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/open-data.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/ogc/features.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/ogc/styles.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/stac/stac.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'featureserver/featureserver-access.service.ts', PUBLIC_CATALOG),

  row(
    'AgoOauthConnection',
    'findFirst',
    'import-ago/connections.service.ts',
    "Duplicate check for the operator's own connections, which have a null org id by design (W2-6, #899).",
  ),
  row(
    'AgoOauthConnection',
    'findMany',
    'import-ago/connections.service.ts',
    "The org's own connections or the operator's shared ones. Shared rows have a null org id by design (W2-6, #899); the read policy on ago_oauth_connection has the same two-way rule, and writes to a null-org row run as system work after the operator check.",
  ),
];

const matches = (a: TripwireAllow, v: Violation): boolean =>
  a.model === v.model && a.operation === v.operation && v.site.includes(a.file);

/** Open queries not on the list, and list entries nothing matched. */
export function tripwireProblems(violations: Violation[]): string[] {
  const problems: string[] = [];
  for (const v of violations) {
    if (!TRIPWIRE_ALLOW.some((a) => matches(a, v))) {
      problems.push(`${v.model}.${v.operation} ${v.reason} at ${v.site} where=${v.where}`);
    }
  }
  for (const a of TRIPWIRE_ALLOW) {
    if (!violations.some((v) => matches(a, v))) {
      problems.push(`stale allow entry: ${a.model}.${a.operation} in ${a.file} (${a.reason})`);
    }
  }
  return problems;
}
