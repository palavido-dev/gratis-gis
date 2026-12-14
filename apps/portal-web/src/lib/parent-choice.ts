// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Choosing the parent of a placed record when its location does not
 * settle it. A `link` layer rule fills the parent key when the point
 * falls inside exactly one parent. On zero or several matches it fills
 * nothing and returns a `needsChoice` entry; this file reads those
 * entries and applies the person's pick. Design: plan/place-to-link-design.md.
 */

export interface ParentCandidate {
  /** The parent's key (its global id). */
  key: string;
  /** What the person sees, usually the parent's name. */
  label: string;
  /** Straight-line distance from the placed point, when known. */
  distanceM?: number;
}

export interface ParentChoice {
  ruleId: string;
  /** The child field that holds the parent key. */
  field: string;
  candidates: ParentCandidate[];
}

/**
 * Reads the `needsChoice` list of a rules result. Anything malformed is
 * dropped, so a newer server shape cannot break the form. Candidates are
 * ordered nearest first, then by name, and repeated keys are collapsed.
 */
export function readParentChoices(raw: unknown): ParentChoice[] {
  if (!Array.isArray(raw)) return [];
  const out: ParentChoice[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.ruleId !== 'string' || typeof o.field !== 'string' || !o.field) continue;
    const seen = new Set<string>();
    const candidates: ParentCandidate[] = [];
    if (Array.isArray(o.candidates)) {
      for (const c of o.candidates) {
        if (!c || typeof c !== 'object') continue;
        const k = (c as Record<string, unknown>).key;
        if (typeof k !== 'string' || !k || seen.has(k)) continue;
        seen.add(k);
        const label = (c as Record<string, unknown>).label;
        const d = (c as Record<string, unknown>).distanceM;
        candidates.push({
          key: k,
          label: typeof label === 'string' && label.trim() ? label.trim() : k,
          ...(typeof d === 'number' && Number.isFinite(d) && d >= 0 ? { distanceM: d } : {}),
        });
      }
    }
    candidates.sort(
      (a, b) =>
        (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity) || a.label.localeCompare(b.label),
    );
    out.push({ ruleId: o.ruleId, field: o.field, candidates });
  }
  return out;
}

/** The properties with the chosen parent's key set. Never mutates. */
export function applyParentChoice(
  properties: Record<string, unknown>,
  choice: Pick<ParentChoice, 'field'>,
  key: string,
): Record<string, unknown> {
  return { ...properties, [choice.field]: key };
}

/** True when the key is still blank, so the form must ask before saving. */
export function parentStillMissing(
  properties: Record<string, unknown>,
  choice: Pick<ParentChoice, 'field'>,
): boolean {
  const v = properties[choice.field];
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

/** "120 m" under a kilometre, else "1.4 km". Metric; locale units come later. */
export function formatCandidateDistance(m: number): string {
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}
