// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The page's cross-filter as a list (#852).
 *
 * It used to be one selection: any click replaced the last one. A
 * threshold ("income above 15,000") is only useful beside a category
 * pick, so a filter widget's selection now STACKS. Two rules keep a
 * page readable:
 *
 *   - A selection with `stack` set (a filter widget) is replaced only
 *     by the same widget's next pick. Every other selection combines
 *     with it by AND.
 *   - A selection without it (a chart click) keeps the old behaviour:
 *     the next chart click replaces the previous one. Three charts
 *     each holding a hidden term is the page nobody can read, and the
 *     stacking is something an author opts into by adding filter
 *     widgets, which print what they hold.
 *
 * Pure so the rules have a spec; the context in runtime-client.tsx is
 * only the React part.
 */
import type { CrossFilterSelection } from '@gratis-gis/shared-types';

const same = (a: CrossFilterSelection, b: CrossFilterSelection): boolean =>
  a.widgetId === b.widgetId && a.field === b.field && a.value === b.value;

/**
 * A click or pick. Passing the selection a widget already holds
 * clears it (the chart bar clicked twice); anything else publishes it.
 */
export function toggleSelection(
  list: readonly CrossFilterSelection[],
  next: CrossFilterSelection,
): CrossFilterSelection[] {
  const mine = list.find((s) => s.widgetId === next.widgetId);
  if (mine && same(mine, next)) {
    return list.filter((s) => s.widgetId !== next.widgetId);
  }
  if (next.stack) {
    return [...list.filter((s) => s.widgetId !== next.widgetId), next];
  }
  // A click replaces the previous click and leaves the stacking
  // filters alone.
  return [...list.filter((s) => s.stack), next];
}

/**
 * Set this widget's own selection to `next`, or remove it with null.
 * The filter widget in compare mode uses this: typing a new value
 * replaces the old one, and clearing the box removes it.
 */
export function setSelection(
  list: readonly CrossFilterSelection[],
  widgetId: string,
  next: CrossFilterSelection | null,
): CrossFilterSelection[] {
  const rest = list.filter((s) => s.widgetId !== widgetId);
  return next ? [...rest, next] : rest;
}

/** The most recently published selection, or null. */
export function latestSelection(
  list: readonly CrossFilterSelection[],
): CrossFilterSelection | null {
  return list.length > 0 ? (list[list.length - 1] ?? null) : null;
}
