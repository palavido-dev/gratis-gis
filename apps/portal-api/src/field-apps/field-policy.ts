// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Logger } from '@nestjs/common';

import type { FieldPolicy, FieldTrackLogPolicy, FieldVoicePolicy } from '@gratis-gis/shared-types';

/**
 * What the portal allows the Android and iOS field apps to do with the microphone and with track logs.
 * An operator sets it with two environment variables:
 *
 * - `PORTAL_FIELD_VOICE`: `on` (default), `on_device` or `off`. Voice capture turns spoken words into form answers.
 *   `on_device` allows it only when the phone recognises speech on the phone itself, so no audio leaves the phone.
 *   `off` hides voice capture.
 * - `PORTAL_FIELD_TRACK_LOGS`: `on` (default) or `off`. Track logs record where the phone has been. `off` stops new
 *   logging; tracks already recorded are kept until they are sent.
 *
 * Unset or empty means the default, which is how the apps behave today. A value that is not one of the listed words
 * stops the portal at startup with a clear message: a typo in a privacy setting must not quietly mean "on".
 */
export const DEFAULT_FIELD_POLICY: FieldPolicy = { voice: 'on', trackLogs: 'on' };

const VOICE: readonly FieldVoicePolicy[] = ['on', 'on_device', 'off'];
const TRACK_LOGS: readonly FieldTrackLogPolicy[] = ['on', 'off'];

export type FieldPolicyResult = { ok: true; policy: FieldPolicy } | { ok: false; error: string };

function pick<T extends string>(name: string, raw: string | undefined, allowed: readonly T[], fallback: T): T | string {
  const text = raw?.trim().toLowerCase();
  if (!text) return fallback;
  if ((allowed as readonly string[]).includes(text)) return text as T;
  return `${name} is "${raw?.trim()}". Use one of: ${allowed.join(', ')}. Leave it unset for the default (${fallback}).`;
}

export function readFieldPolicy(env: NodeJS.ProcessEnv = process.env): FieldPolicyResult {
  const voice = pick('PORTAL_FIELD_VOICE', env.PORTAL_FIELD_VOICE, VOICE, 'on');
  const trackLogs = pick('PORTAL_FIELD_TRACK_LOGS', env.PORTAL_FIELD_TRACK_LOGS, TRACK_LOGS, 'on');
  const errors = [voice, trackLogs].filter((v) => !(v === 'on' || v === 'off' || v === 'on_device'));
  if (errors.length > 0) return { ok: false, error: errors.join(' ') };
  return { ok: true, policy: { voice: voice as FieldVoicePolicy, trackLogs: trackLogs as FieldTrackLogPolicy } };
}

/** The policy to serve. Startup has already refused a bad value, so a bad one here falls back to the default. */
export function fieldPolicy(env: NodeJS.ProcessEnv = process.env): FieldPolicy {
  const r = readFieldPolicy(env);
  return r.ok ? r.policy : DEFAULT_FIELD_POLICY;
}

/** Called at startup, before the portal listens. Throws on a value that is not understood. */
export function checkFieldPolicy(logger: Logger, env: NodeJS.ProcessEnv = process.env): void {
  const r = readFieldPolicy(env);
  if (!r.ok) throw new Error(`Field app settings are not valid. ${r.error}`);
  if (r.policy.voice !== 'on' || r.policy.trackLogs !== 'on') {
    logger.log(`Field apps: voice capture is ${r.policy.voice}, track logs are ${r.policy.trackLogs}.`);
  }
}
