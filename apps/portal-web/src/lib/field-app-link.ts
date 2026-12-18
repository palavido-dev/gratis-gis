// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The link a person hands to a phone so the GratisGIS field app opens one
 * collection.
 *
 * Two forms of the same thing:
 *  - the web link `https://<portal>/open-in-app/<collection id>`: what the
 *    QR code and "copy link" carry. It works in any camera app or message,
 *    and shows a page with an "Open in the app" button;
 *  - the app link `gratisgis://open?portal=<https portal>&collection=<id>`:
 *    what that button points at, and what the apps' own scanner reads from
 *    the web link.
 *
 * The web link is the one people share. An Android App Link or iOS Universal
 * Link would need each portal's domain listed in the published app, which a
 * self-hosted portal on its own address cannot be, so the landing page does
 * that hop instead. Apps accept https portals only; the app link refuses
 * anything else, and so do the apps.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCollectionId(id: string): boolean {
  return UUID.test(id);
}

/** The shareable web link for a collection on the portal at `origin`. */
export function collectionWebLink(origin: string, collectionId: string): string {
  return `${origin.replace(/\/+$/, '')}/open-in-app/${collectionId}`;
}

/**
 * The `gratisgis://open` link for the same collection, or null when the
 * origin is not https or the id is not a collection id (the apps would
 * refuse it, so the page does not offer it).
 */
export function collectionAppLink(origin: string, collectionId: string): string | null {
  if (!isCollectionId(collectionId)) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const params = new URLSearchParams({ portal: url.origin, collection: collectionId });
  return `gratisgis://open?${params.toString()}`;
}
