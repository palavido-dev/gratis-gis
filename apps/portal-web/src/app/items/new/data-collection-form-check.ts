// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Item } from '@gratis-gis/shared-types';

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** Forms come in pages of this many; the server's own ceiling is 1000. */
const FORM_PAGE = 500;
/** A stop in case a total header is wrong, so the loop cannot run on. */
const MAX_PAGES = 40;

/**
 * Every form the person can read. Reads page after page until the total the
 * server reports is reached, so a long list is not cut off silently.
 */
export async function loadAllForms(
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<Array<Pick<Item, 'id' | 'title'>>> {
  const out: Array<Pick<Item, 'id' | 'title'>> = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetcher(
      `/api/portal/items?type=form&lite=1&limit=${FORM_PAGE}&offset=${out.length}`,
      signal ? { signal } : {},
    );
    if (!res.ok) throw new Error(String(res.status));
    const body = (await res.json()) as Item[] | { items?: Item[] };
    const rows = Array.isArray(body) ? body : (body.items ?? []);
    for (const i of rows) out.push({ id: i.id, title: i.title });
    const total = Number.parseInt(res.headers?.get?.('X-Total-Count') ?? '', 10);
    if (rows.length === 0 || rows.length < FORM_PAGE) break;
    if (Number.isFinite(total) && out.length >= total) break;
  }
  return out;
}

export type AnswersAccess =
  | { status: 'ok' }
  /** The person cannot edit the answers table. ownerId when it can be read. */
  | { status: 'denied'; ownerId: string | null }
  /** The check itself failed, so nothing is known. */
  | { status: 'error' };

/**
 * Can the person add to a form's answers table? A collection lends only what
 * its owner holds, and the person creating it is the owner, so the table must
 * be editable by them now. Anything but a clear yes is not a pass.
 */
export async function checkAnswersEditable(
  fetcher: Fetcher,
  dataLayerId: string,
): Promise<AnswersAccess> {
  let canEdit: boolean;
  try {
    const res = await fetcher(`/api/portal/items/${dataLayerId}/permissions`);
    if (res.status === 403 || res.status === 404) {
      return { status: 'denied', ownerId: await ownerOf(fetcher, dataLayerId) };
    }
    if (!res.ok) return { status: 'error' };
    const body = (await res.json()) as { canEdit?: unknown };
    canEdit = body?.canEdit === true;
  } catch {
    return { status: 'error' };
  }
  if (canEdit) return { status: 'ok' };
  return { status: 'denied', ownerId: await ownerOf(fetcher, dataLayerId) };
}

async function ownerOf(fetcher: Fetcher, itemId: string): Promise<string | null> {
  try {
    const res = await fetcher(`/api/portal/items/${itemId}`);
    if (!res.ok) return null;
    const item = (await res.json()) as { ownerId?: unknown };
    return typeof item.ownerId === 'string' && item.ownerId.length > 0 ? item.ownerId : null;
  } catch {
    return null;
  }
}
