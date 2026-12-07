// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Deleting a feature that has related records (Matt, Dec 6: delete
 * them too, after a warning that gives the count).
 *
 * The API refuses such a delete with 409 RELATED_RECORDS_EXIST unless
 * the request says `deleteRelated: true`. Callers ask the API first
 * with a dry run (`checkOnly`), put the counts in their confirmation,
 * and send the real delete with the flag only when there were related
 * records to confirm.
 */

export interface RelatedDeleteCount {
  layerId: string;
  label: string;
  recordName: string;
  count: number;
  onParentDelete: 'block' | 'delete';
  /** Records the caller may not delete (someone else's, outside their area, or on a table they cannot edit). */
  othersCount?: number;
}

/**
 * Why a delete cannot go ahead, or null when it can: a table set to
 * block, or related records that are not the caller's to delete.
 */
export function relatedDeleteRefusal(
  counts: readonly RelatedDeleteCount[],
): { kind: 'blocked' } | { kind: 'notYours'; others: number } | null {
  if (counts.some((c) => c.onParentDelete === 'block')) return { kind: 'blocked' };
  const others = counts.reduce((n, c) => n + (c.othersCount ?? 0), 0);
  return others > 0 ? { kind: 'notYours', others } : null;
}

/**
 * The related records a delete of `url` would take with it. Empty on
 * any failure: the real delete still answers with the counts, so a
 * failed preview can only cost the warning's detail, never data.
 */
export async function relatedDeletePreview(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RelatedDeleteCount[]> {
  try {
    const res = await fetchImpl(url, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ checkOnly: true }),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { related?: unknown };
    return Array.isArray(body.related) ? (body.related as RelatedDeleteCount[]) : [];
  } catch {
    return [];
  }
}

/** "11 Sampling visits, 1 Bottles" for a confirmation sentence. */
export function relatedDeleteList(counts: readonly RelatedDeleteCount[]): string {
  return counts.map((c) => `${c.count} ${c.label}`).join(', ');
}

/** The real delete, confirming related records when there are any. */
export function deleteFeatureRequest(
  url: string,
  related: readonly RelatedDeleteCount[],
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const confirmable = related.length > 0 && relatedDeleteRefusal(related) === null;
  return confirmable
    ? fetchImpl(url, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deleteRelated: true }),
      })
    : fetchImpl(url, { method: 'DELETE' });
}
