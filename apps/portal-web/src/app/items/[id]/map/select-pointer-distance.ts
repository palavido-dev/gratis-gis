// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Hit radius, in pixels, that terra-draw's select mode uses to decide whether
 * a press is "on" a vertex or midpoint. terra-draw's own default is 40 px,
 * which on a small or zoomed-out polygon covers most of the shape, so a press
 * meant to drag the whole feature picked up a vertex instead (#867).
 *
 * A mouse is precise, so a small radius keeps vertex grabs deliberate. A
 * finger or stylus is not, so coarse pointers get a larger radius to keep
 * vertices grabbable on tablets and in the field app.
 */
export const SELECT_POINTER_DISTANCE_FINE = 12;
export const SELECT_POINTER_DISTANCE_COARSE = 24;

/** Pick the select-mode hit radius for the current primary pointer. */
export function selectPointerDistance(): number {
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches
    ) {
      return SELECT_POINTER_DISTANCE_COARSE;
    }
  } catch {
    /* matchMedia can throw in odd embedded webviews; fall back to mouse */
  }
  return SELECT_POINTER_DISTANCE_FINE;
}
