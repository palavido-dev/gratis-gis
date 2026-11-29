// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Database checkouts that run with no tenant context, each with the
// reason that is fine. Under the database lock such a checkout sees no
// rows of a locked table, which fails safe but looks like an empty
// result, so every one must be listed. An entry nothing matched any
// more fails the suite, so the list only shrinks.

export type NoContextAllow = { site: string; reason: string };

export const NO_CONTEXT_ALLOW: NoContextAllow[] = [];

/** Sites with no context that are not listed, and list entries nothing matched. */
export function noContextProblems(sites: ReadonlyMap<string, number>): string[] {
  const problems: string[] = [];
  for (const [site, n] of sites) {
    if (!NO_CONTEXT_ALLOW.some((a) => site.includes(a.site))) {
      problems.push(`no tenant context (${n}x) at ${site}`);
    }
  }
  for (const a of NO_CONTEXT_ALLOW) {
    if (![...sites.keys()].some((s) => s.includes(a.site))) {
      problems.push(`stale no-context entry: ${a.site} (${a.reason})`);
    }
  }
  return problems;
}
