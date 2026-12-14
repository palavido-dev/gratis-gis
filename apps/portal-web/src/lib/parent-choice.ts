// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Choosing the parent of a placed record when its location does not
 * settle it. A `link` layer rule fills the parent key when the point
 * falls inside exactly one parent. On zero or several matches it fills
 * nothing and returns a `needsChoice` entry; this file reads those
 * entries and applies the person's pick. Design: plan/place-to-link-design.md.
 */

export interface ParentCandidate {
  /** The parent's key (its global id), kept as the rule returned it so it is written back unchanged. */
  key: string | number;
  /** Other fields the rule copies from the parent, e.g. its name. */
  copy: Record<string, unknown>;
  /** What the person sees, usually the parent's name. */
  label: string;
  /** Straight-line distance from the placed point, when known. */
  distanceM?: number;
}

/** none: in no parent. several: in more than one. moved: the point left its parent. */
export type ParentChoiceReason = 'none' | 'several' | 'moved';

export interface ParentChoice {
  ruleId: string;
  reason: ParentChoiceReason;
  /** The child field that holds the parent key. */
  field: string;
  candidates: ParentCandidate[];
}

/**
 * Reads the `needsChoice` list of a rules result. Anything malformed is
 * dropped, so a newer server shape cannot break the form. Repeated keys
 * are collapsed and the engine's nearest-first order is kept.
 */
export function readParentChoices(raw: unknown): ParentChoice[] {
  if (!Array.isArray(raw)) return [];
  const out: ParentChoice[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.ruleId !== 'string' || typeof o.field !== 'string' || !o.field) continue;
    const reason: ParentChoiceReason =
      o.reason === 'several' || o.reason === 'moved' ? o.reason : 'none';
    const seen = new Set<string>();
    const candidates: ParentCandidate[] = [];
    if (Array.isArray(o.candidates)) {
      for (const c of o.candidates) {
        if (!c || typeof c !== 'object') continue;
        const k = (c as Record<string, unknown>).key;
        if (typeof k === 'number' ? !Number.isFinite(k) : typeof k !== 'string' || !k) continue;
        const id = String(k);
        if (seen.has(id)) continue;
        seen.add(id);
        const rawCopy = (c as Record<string, unknown>).copy;
        const label = (c as Record<string, unknown>).label;
        const d = (c as Record<string, unknown>).distanceM;
        candidates.push({
          key: k as string | number,
          copy:
            rawCopy && typeof rawCopy === 'object' && !Array.isArray(rawCopy)
              ? { ...(rawCopy as Record<string, unknown>) }
              : {},
          label: typeof label === 'string' && label.trim() ? label.trim() : id,
          ...(typeof d === 'number' && Number.isFinite(d) && d >= 0 ? { distanceM: d } : {}),
        });
      }
    }
    // The engine lists candidates nearest first. Re-sort only when every
    // candidate carries a distance; otherwise keep the order given.
    if (candidates.every((c) => c.distanceM !== undefined)) {
      candidates.sort((x, y) => x.distanceM! - y.distanceM! || x.label.localeCompare(y.label));
    }
    out.push({ ruleId: o.ruleId, reason, field: o.field, candidates });
  }
  return out;
}

/** The properties with the chosen parent's key and copied fields set. Never mutates. */
export function applyParentChoice(
  properties: Record<string, unknown>,
  choice: Pick<ParentChoice, 'field' | 'candidates'>,
  key: string | number,
): Record<string, unknown> {
  const picked = choice.candidates.find((c) => c.key === key);
  return { ...properties, ...(picked?.copy ?? {}), [choice.field]: key };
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
