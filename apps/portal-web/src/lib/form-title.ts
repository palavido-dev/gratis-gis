// SPDX-License-Identifier: AGPL-3.0-or-later
import { shownFormTitle } from '@gratis-gis/form-schema';

/**
 * The title a form starts with in the designer. A form made as a new item has no title of its own yet, but its item has
 * one, so the item's name is used rather than "Untitled form". A title someone wrote on the form is kept. A form saved
 * earlier with only the placeholder, in any of the languages, takes the item's name too, so it stops showing as
 * untitled in the designer and the field app. A form someone really named "Untitled form" is treated as unnamed and
 * shows the item's name; the title box shows it before anything is saved, so nothing changes silently. The item's title
 * is the fallback only when it has something to say. Once a form has saved the item's name as its own title, a later
 * rename of the item does not follow it, as with any written title.
 */
export function startingFormTitle(formTitle: string | null | undefined, itemTitle: string | null | undefined): string {
  return shownFormTitle(formTitle, itemTitle);
}
