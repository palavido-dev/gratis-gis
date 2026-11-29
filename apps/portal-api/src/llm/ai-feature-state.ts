// SPDX-License-Identifier: AGPL-3.0-or-later
import { aiBuildDisabledReason } from './ai-env.js';

/**
 * Which AI features an organization can use right now, and why a
 * feature is off when it is. Shown on the admin AI page (#875) so an
 * admin does not have to submit a request to find out.
 */
export type AiFeatureId = 'build' | 'draft' | 'ask';

export type AiFeatureOffReason =
  | 'no-provider'
  | 'env-flag'
  | 'public-testing'
  | 'daily-cap';

export interface AiFeatureState {
  id: AiFeatureId;
  enabled: boolean;
  reason: AiFeatureOffReason | null;
}

export function aiFeatureStates(args: {
  /** A provider is saved and its key decrypts. */
  configured: boolean;
  /** The organization's daily call cap is used up. */
  dailyCapReached?: boolean;
  /** Overridable for tests; defaults to the live env. */
  buildReason?: 'env' | 'public-testing' | null;
}): AiFeatureState[] {
  const buildReason =
    args.buildReason === undefined ? aiBuildDisabledReason() : args.buildReason;
  const common = (): AiFeatureOffReason | null =>
    !args.configured ? 'no-provider' : args.dailyCapReached ? 'daily-cap' : null;
  const state = (
    id: AiFeatureId,
    reason: AiFeatureOffReason | null,
  ): AiFeatureState => ({ id, enabled: reason === null, reason });

  const buildFlag: AiFeatureOffReason | null =
    buildReason === 'env'
      ? 'env-flag'
      : buildReason === 'public-testing'
        ? 'public-testing'
        : null;
  // With no provider nothing works, and that is the fix to name first.
  const buildOff = !args.configured ? 'no-provider' : (buildFlag ?? common());
  return [
    state('build', buildOff),
    state('draft', common()),
    state('ask', common()),
  ];
}
