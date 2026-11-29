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
  "A signed-in caller reading another org's public catalog, feed or page (`?org=` or a host naming the org). The context is the caller's org, the filter names the page's org. The rule for public reads on `item` is step 6 of the revised plan; until then these keep the caller's stamp, so step 5 must not lock `item`.";
const INSTALL_WIDE =
  'Install-wide on purpose: the route is for the operator org, or the sweep reads every org. It must run as system work before the policies on this table are switched on (step 5); under the app login it would see only its own org.';
const PARENT_KEY =
  'Filtered by an item id the route already checked with items.get(), which holds the org. Add the org id to the filter when the policies land (step 5), so the filter and the lock agree.';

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
  row('Item', 'findMany', 'public/ogc/features.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/ogc/styles.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'public/stac/stac.controller.ts', PUBLIC_CATALOG),
  row('Item', 'findMany', 'featureserver/featureserver-access.service.ts', PUBLIC_CATALOG),

  row('Feedback', 'findMany', 'feedback/feedback-admin.controller.ts', INSTALL_WIDE),
  row('Feedback', 'count', 'feedback/feedback-admin.controller.ts', INSTALL_WIDE),
  row('Feedback', 'groupBy', 'feedback/feedback-admin.controller.ts', INSTALL_WIDE),
  row('MapIconUpload', 'findMany', 'admin/housekeeping.service.ts', INSTALL_WIDE),
  row('Item', 'findMany', 'admin/housekeeping.service.ts', INSTALL_WIDE),
  row('OfflinePackage', 'findMany', 'admin/housekeeping.service.ts', INSTALL_WIDE),
  row('ImportJob', 'count', 'admin/readiness.service.ts', INSTALL_WIDE),

  row('OfflinePackage', 'findMany', 'offline-package.service.ts', PARENT_KEY),
  row('ScriptRun', 'findMany', 'scripts/scripts.service.ts', PARENT_KEY),
  row('FormSubmission', 'findMany', 'forms/forms.service.ts', PARENT_KEY),
  row('FormSubmission', 'count', 'forms/forms.service.ts', PARENT_KEY),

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
    "The org's own connections or the operator's shared ones. Shared rows have a null org id by design (W2-6, #899); the policy needs the same two-way rule.",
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
