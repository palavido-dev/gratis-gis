// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The title a form starts with in the designer. A form made as a new item has no title of its own yet, but its item has
 * one, so the item's name is used rather than "Untitled form". A title someone wrote on the form is kept. A form saved
 * earlier with only the placeholder takes the item's name too, so it stops showing as untitled in the designer and the
 * field app. The item's title is the fallback only when it has something to say.
 */
export function startingFormTitle(formTitle: string | null | undefined, itemTitle: string | null | undefined, placeholder: string): string {
  const own = (formTitle ?? '').trim();
  const named = (itemTitle ?? '').trim();
  const isPlaceholder = own === '' || own === placeholder.trim();
  if (!isPlaceholder) return formTitle as string;
  return named || own || placeholder;
}
