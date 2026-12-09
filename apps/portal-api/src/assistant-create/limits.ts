// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Runaway guards on what assistants may create. They exist to stop a
 * loop or a confused model, not to ration normal work: one working
 * session easily makes dozens of items (data, maps, apps), so the
 * defaults are generous. An admin can change them per org
 * (`organization.assistant_create_limits`, a JSON object with any of
 * these keys); a missing or bad value keeps the default.
 */
export interface CreateLimits {
  perGrantPerHour: number;
  perGrantPerDay: number;
  perUserPerDay: number;
  perOrgPerDay: number;
  /** Live (not deleted) assistant-made items one person may hold. */
  liveItemsPerUser: number;
}

export const DEFAULT_CREATE_LIMITS: CreateLimits = {
  perGrantPerHour: 60,
  perGrantPerDay: 200,
  perUserPerDay: 500,
  perOrgPerDay: 2000,
  liveItemsPerUser: 1000,
};

const MAX = 100_000;

export function parseCreateLimits(raw: unknown): CreateLimits {
  const out = { ...DEFAULT_CREATE_LIMITS };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(out) as (keyof CreateLimits)[]) {
    const v = rec[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX) out[key] = v;
  }
  return out;
}

export const ASSISTANT_TAG = 'made-by-assistant';
