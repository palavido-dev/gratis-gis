// SPDX-License-Identifier: AGPL-3.0-or-later

/** The parts of a trace answer that list valves. */
export interface ValveLists {
  valvesToClose: readonly { id: string }[];
  widenedAcross: readonly { id: string }[];
  endOfLine: readonly { id: string }[];
  alreadyClosed: readonly { id: string }[];
}

/**
 * The number each valve has for the crew, kept steady while they work the same spot. A valve keeps its number when
 * another one is marked "will not turn" and the answer changes (it may move to another list, but "valve 3" is still
 * the same valve); valves that appear for the first time take the next free numbers, in list order. Start again from
 * an empty map for a new spot or a different kind of trace.
 */
export function nextValveNumbers(prev: Readonly<Record<string, number>>, answer: ValveLists): Record<string, number> {
  const out: Record<string, number> = { ...prev };
  let n = Object.values(out).reduce((m, v) => Math.max(m, v), 0);
  for (const list of [answer.valvesToClose, answer.endOfLine, answer.widenedAcross, answer.alreadyClosed]) {
    for (const v of list) {
      if (out[v.id] === undefined) out[v.id] = ++n;
    }
  }
  return out;
}
