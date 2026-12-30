// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pure rules for the provider account check: what an answer from the
 * person's identity provider means, and how fresh a past answer must be.
 *
 * The check redeems the refresh token the provider gave at sign-in. Only a
 * definitive answer ends access; anything else keeps the last state, and the
 * per-person limit (`limitExceeded`) bounds how long that can go on.
 */

export type ProviderVerdict =
  /** The provider accepted the token: the account is on. */
  | { kind: 'ok' }
  /** The account is disabled or deleted. */
  | { kind: 'off'; code: string | null }
  /**
   * The provider ended the person's sessions (Revoke sessions). The account is not turned off: it also happens
   * to someone who only lost a phone. The person's portal sessions end and they sign in again with the provider.
   */
  | { kind: 'revoked'; code: string | null }
  /** The account is on, but the person must sign in again (MFA, a sign-in frequency rule, a policy block). */
  | { kind: 'reauth'; code: string | null }
  /** The token is too old or was never valid. Same handling as a person with no token. */
  | { kind: 'expired'; code: string | null }
  /** The provider could not be reached or answered with a server error or throttling. */
  | { kind: 'unreachable' }
  /** The sign-in app's own credentials were refused, or the answer was not understood. Keeps the last state. */
  | { kind: 'misconfigured'; code: string | null };

/** Microsoft codes: the account is disabled (50057) or not found (50034). */
const OFF_CODES = new Set(['50057', '50034']);
/** Microsoft code: the grant was revoked, which is what Revoke sessions does (50173). */
const REVOKED_CODES = new Set(['50173']);
/** Microsoft codes: a sign-in is needed again. 50076 and 50079 MFA, 50158 external challenge, 53003 blocked by policy, 70043 refresh token expired by a sign-in frequency rule, 70044 session expired, 50074 strong auth, 50072 MFA enrollment. */
const REAUTH_CODES = new Set(['50076', '50079', '50158', '53003', '70043', '70044', '50074', '50072', '50097', '50129']);
/** Microsoft codes: the refresh token expired by age or inactivity (700081, 700082). */
const EXPIRED_CODES = new Set(['700081', '700082']);
/** Microsoft codes: the sign-in app itself was refused (bad secret 7000215, secret expired 7000222, unknown app 700016). */
const APP_CODES = new Set(['7000215', '7000222', '700016', '7000218']);

/** The AADSTS number in an error description, or null. */
export function aadstsCode(description: string | null | undefined): string | null {
  const m = /AADSTS(\d{4,7})/i.exec(description ?? '');
  return m ? m[1]! : null;
}

interface ErrorBody {
  error?: unknown;
  error_description?: unknown;
}

function asErrorBody(body: unknown): ErrorBody {
  return body !== null && typeof body === 'object' ? (body as ErrorBody) : {};
}

/**
 * Classify what the provider's token endpoint said to a refresh token.
 * `status` is 0 for a network error or timeout. An unknown answer is never
 * treated as "off": a wrong guess would lock out a working account.
 */
export function classifyRefresh(status: number, body: unknown): ProviderVerdict {
  if (status === 0 || status === 429 || status >= 500) return { kind: 'unreachable' };
  const b = asErrorBody(body);
  if (status >= 200 && status < 300) {
    // Only a real token answer counts as "account on". A 200 with a web page, an empty object or anything else
    // (a proxy, a captive portal, a wrong address) must never move the last good time.
    const access = (body as { access_token?: unknown } | null)?.access_token;
    return b.error === undefined && typeof access === 'string' && access !== ''
      ? { kind: 'ok' }
      : { kind: 'misconfigured', code: null };
  }

  const error = typeof b.error === 'string' ? b.error : '';
  const description = typeof b.error_description === 'string' ? b.error_description : '';
  const code = aadstsCode(description);

  if (code !== null) {
    if (OFF_CODES.has(code)) return { kind: 'off', code };
    if (REVOKED_CODES.has(code)) return { kind: 'revoked', code };
    if (REAUTH_CODES.has(code)) return { kind: 'reauth', code };
    if (EXPIRED_CODES.has(code)) return { kind: 'expired', code };
    if (APP_CODES.has(code)) return { kind: 'misconfigured', code };
  }
  if (error === 'interaction_required' || error === 'login_required' || error === 'consent_required') {
    return { kind: 'reauth', code };
  }
  if (error === 'invalid_client' || error === 'unauthorized_client' || error === 'unsupported_grant_type') {
    return { kind: 'misconfigured', code };
  }
  // Providers other than Entra: Keycloak says "User disabled" for a disabled account.
  if (error === 'invalid_grant' && /\b(user (is )?disabled|account (is )?disabled|user (not found|deleted))\b/i.test(description)) {
    return { kind: 'off', code };
  }
  return { kind: 'misconfigured', code };
}

/**
 * A short, safe summary of an answer that was not a plain yes, for the admin panel and the log: the status, the
 * error word and the AADSTS number. Never the description text, a token or a secret.
 */
export function describeAnswer(status: number, body: unknown): string {
  if (status === 0) return 'no answer from the provider (network error or timeout)';
  const b = asErrorBody(body);
  const error = typeof b.error === 'string' && /^[a-z_]{1,40}$/.test(b.error) ? b.error : null;
  const code = aadstsCode(typeof b.error_description === 'string' ? b.error_description : null);
  if (status >= 200 && status < 300) {
    const access = (body as { access_token?: unknown } | null)?.access_token;
    return typeof access === 'string' && access !== '' ? `HTTP ${status} with a token` : `HTTP ${status} without an access token`;
  }
  return ['HTTP ' + status, error, code === null ? null : `AADSTS${code}`].filter(Boolean).join(' ');
}

export interface CheckWindows {
  /** Younger than this: serve without asking. */
  freshMs: number;
  /** Older than this: ask before serving. Between the two: serve, ask in the background. */
  blockMs: number;
}

export const DEFAULT_WINDOWS: CheckWindows = { freshMs: 2 * 60_000, blockMs: 15 * 60_000 };

export type DueAction = 'serve' | 'serve_and_refresh' | 'check_first';

/** What to do with a request, given the last time the provider accepted the person's token. */
export function dueAction(lastOkAt: Date | null, now: Date, w: CheckWindows = DEFAULT_WINDOWS): DueAction {
  if (lastOkAt === null) return 'check_first';
  const age = now.getTime() - lastOkAt.getTime();
  if (age < w.freshMs) return 'serve';
  if (age < w.blockMs) return 'serve_and_refresh';
  return 'check_first';
}

/** Bounds, in hours, for the per-person limit. */
export const LIMIT_MIN_HOURS = 12;
export const LIMIT_MAX_HOURS = 14 * 24;
export const LIMIT_DEFAULT_HOURS = 72;

/**
 * True when a person has gone too long without a good answer. `since` is the
 * last good check, or for someone with no good check yet, the moment the
 * check started to apply to them. `limitHours` null means the limit is off.
 */
export function limitExceeded(since: Date, now: Date, limitHours: number | null): boolean {
  if (limitHours === null) return false;
  return now.getTime() - since.getTime() > limitHours * 3_600_000;
}

/** A stored or typed limit, held to the allowed range; anything unusable gives the default. */
export function normalizeLimitHours(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return LIMIT_DEFAULT_HOURS;
  return Math.min(LIMIT_MAX_HOURS, Math.max(LIMIT_MIN_HOURS, Math.round(n)));
}

/**
 * The operator's override from the environment. Only "off" has an effect: it forces the check off everywhere. "on" is
 * ignored, because a check forced on without the readiness the admin switch demands (a client secret, the broker role)
 * can never succeed and would lock every provider user out when their limit runs out.
 */
export function providerCheckEnv(env: NodeJS.ProcessEnv = process.env): 'on' | 'off' | null {
  const v = env.GRATIS_PROVIDER_CHECK?.trim().toLowerCase();
  return v === 'on' ? 'on' : v === 'off' ? 'off' : null;
}

/**
 * What an admin saved for one sign-in method. `limitHours` null means no limit. `limitSaved` is false when the admin
 * never chose a limit (the default applies, and the environment value may stand in for it); a saved 72 is a choice.
 */
export interface ProviderCheckSetting {
  enabled: boolean;
  limitHours: number | null;
  limitSaved: boolean;
  /** Days a person's own keys (and other credentials with no sign-in of their own) keep working after their last sign-in. SAML methods only. */
  keyWindowDays: number;
  /** False until an admin chose a window; the default (7 days) applies until then. */
  keyWindowSaved: boolean;
  /** When the switch was last turned on. People with no stored token start their limit from here. */
  enabledAt: Date | null;
}

/** The key window for a SAML method: how many days a person's own keys outlast their last sign-in. */
export const KEY_WINDOW_DEFAULT_DAYS = 7;
export const KEY_WINDOW_MIN_DAYS = 1;
export const KEY_WINDOW_MAX_DAYS = 90;

/** A stored or typed key window, held to the allowed range; anything unusable gives the default. */
export function normalizeKeyWindowDays(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return KEY_WINDOW_DEFAULT_DAYS;
  return Math.min(KEY_WINDOW_MAX_DAYS, Math.max(KEY_WINDOW_MIN_DAYS, Math.round(n)));
}

export const DEFAULT_SETTING: ProviderCheckSetting = {
  enabled: false,
  limitHours: LIMIT_DEFAULT_HOURS,
  limitSaved: false,
  keyWindowDays: KEY_WINDOW_DEFAULT_DAYS,
  keyWindowSaved: false,
  enabledAt: null,
};

/** Read the saved settings for a method from the organization's JSON; anything unusable is the default (off). */
export function readProviderCheckSetting(raw: unknown, alias: string): ProviderCheckSetting {
  if (raw === null || typeof raw !== 'object') return DEFAULT_SETTING;
  const row = (raw as Record<string, unknown>)[alias];
  if (row === null || typeof row !== 'object') return DEFAULT_SETTING;
  const r = row as { enabled?: unknown; limitHours?: unknown; enabledAt?: unknown; keyWindowDays?: unknown };
  const at = typeof r.enabledAt === 'string' ? new Date(r.enabledAt) : null;
  const limitSaved = r.limitHours !== undefined;
  return {
    enabled: r.enabled === true,
    limitHours: r.limitHours === null ? null : normalizeLimitHours(r.limitHours ?? LIMIT_DEFAULT_HOURS),
    limitSaved,
    keyWindowDays: r.keyWindowDays === undefined ? KEY_WINDOW_DEFAULT_DAYS : normalizeKeyWindowDays(r.keyWindowDays),
    keyWindowSaved: r.keyWindowDays !== undefined,
    enabledAt: at !== null && !Number.isNaN(at.getTime()) ? at : null,
  };
}

/** Whether the check runs for a method: the environment can only force it off; otherwise the saved setting decides. */
export function providerCheckActive(setting: ProviderCheckSetting, env: NodeJS.ProcessEnv = process.env): boolean {
  return providerCheckEnv(env) === 'off' ? false : setting.enabled;
}

/** After a failed try, wait this long before asking the provider about the same person again. */
export const RETRY_AFTER_FAILURE_MS = 60_000;

/** Answers that mean "could not tell", for which a back-off applies. */
const UNCLEAR_STATES = new Set(['unreachable', 'misconfigured', 'expired']);

/** A "sign in again" answer held because no good answer ever followed this sign-in (see ProviderEnforcementService). */
export const HELD_STATE = 'held';
/** While an answer is held, the provider is asked about the same person at most this often. */
export const RETRY_AFTER_HELD_MS = 15 * 60_000;

/** True when the last try for a person failed to tell and was less than a minute ago. */
export function inBackoff(lastState: string, lastTryAt: Date | null, now: Date): boolean {
  if (lastTryAt === null) return false;
  if (lastState === HELD_STATE) return now.getTime() - lastTryAt.getTime() < RETRY_AFTER_HELD_MS;
  if (!UNCLEAR_STATES.has(lastState)) return false;
  return now.getTime() - lastTryAt.getTime() < RETRY_AFTER_FAILURE_MS;
}

/**
 * The moment the limit counts from: the later of the last good answer (or, for someone never checked, when their row
 * began) and their latest real sign-in at the provider (`auth_time` of a provider session). A fresh sign-in at the
 * provider proves the account was on, so signing in again always works for someone still on, even when the check
 * itself cannot work. Single sign-on with an old session keeps its old `auth_time` and moves nothing.
 */
export function limitSince(lastOkAt: Date | null, createdAt: Date, authTimeSeconds?: number | undefined): Date {
  const base = lastOkAt ?? createdAt;
  if (authTimeSeconds === undefined || !Number.isFinite(authTimeSeconds)) return base;
  const t = authTimeSeconds * 1000;
  return t > base.getTime() ? new Date(t) : base;
}

/**
 * What the refreshed ID token says about the person's groups, in three states:
 * a list (possibly empty), none (the claim is absent), or too many (Entra drops
 * the claim above 200 groups in a JWT and leaves a `_claim_names` marker instead).
 * A caller syncs groups only after a good check, and treats `none` and `too_many`
 * as "unknown", never as "removed from every group".
 */
export type ProviderGroups =
  | { state: 'list'; groups: string[] }
  | { state: 'none' }
  | { state: 'too_many' };

export function groupsFromIdToken(idToken: unknown, claim = 'groups'): ProviderGroups {
  if (typeof idToken !== 'string') return { state: 'none' };
  const part = idToken.split('.')[1];
  if (!part) return { state: 'none' };
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return { state: 'none' };
  }
  const names = payload._claim_names;
  if (names !== null && typeof names === 'object' && claim in (names as Record<string, unknown>)) {
    return { state: 'too_many' };
  }
  const v = payload[claim];
  if (Array.isArray(v)) return { state: 'list', groups: v.filter((x): x is string => typeof x === 'string') };
  if (typeof v === 'string') return { state: 'list', groups: [v] };
  return { state: 'none' };
}
