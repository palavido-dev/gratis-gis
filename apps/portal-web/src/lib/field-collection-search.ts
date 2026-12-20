// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Collections search: every word typed must appear in the title, a
 * tag or the description, in any order and any case. The same rule as
 * the Android and iOS apps' CollectionSearch, and pure so it works on
 * the list as it stands, offline included.
 */
export function matchesSearch(
  row: { title: string; tags?: string[]; description?: string | null },
  query: string,
): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [row.title, ...(row.tags ?? []), row.description ?? ''].join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}
