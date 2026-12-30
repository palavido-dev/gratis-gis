// SPDX-License-Identifier: AGPL-3.0-or-later

/** What the server's SAML check says about one method. */
export interface SamlCheck {
  alias: string;
  state: 'ok' | 'changed' | 'unsafe' | 'missing_method' | 'not_pinned';
  problems: string[];
  entityId: string | null;
  preset: 'entra' | 'other' | null;
  /** The stored settings require signed assertions (the Entra rule). */
  signedAssertions?: boolean;
  /** The ID Keycloak itself sends as the portal's, when it could be read. */
  spEntityId?: string | null;
  /** The latest sign-in through it carried no sign-in time, so the daily limit cannot work. */
  authTimeMissing?: boolean;
  /** A sign-in client's tokens do not carry the sign-in method, so SAML sessions are not limited. */
  aliasClaimMissing?: boolean;
  /** The attribute people are identified by instead of the ID sent with the sign-in; null for that ID. */
  identifyAttribute?: string | null;
  /** What people of this method are held to. */
  limits?: SamlLimits;
  /** The signing certificates the method holds. */
  certificates?: Array<{ fingerprint: string; notAfter: string; notBefore?: string }>;
  /** What the daily look at the provider's metadata address found. */
  certWatch?: SamlCertWatch;
}

/** Where the background sign-out of a method stands. `stalled`: a worker took it and has gone quiet (the portal may have restarted). */
export interface SamlSignOutView {
  state: 'waiting' | 'running' | 'stalled' | 'done';
  requestedAt: string;
  total: number | null;
  done: number | null;
  failed: number | null;
  /** stopped: an error ended it. lookup: the list of people linked to the method could not be read. */
  error?: 'stopped' | 'lookup' | null;
}

export interface SamlCertWatch {
  hasAddress: boolean;
  lastFetchOkAt: string | null;
  unreachableSince: string | null;
  /** Metadata the portal's own checks refuse, and why (shown as written by the server, in English). */
  refused?: { reason: string; seenAt: string | null } | null;
  /** The sign-out of everyone on the method that runs in the background, or null when none was asked for. */
  signOut?: SamlSignOutView | null;
  pending: {
    fresh: Array<{ fingerprint: string; notAfter: string; notBefore?: string }>;
    gone: string[];
    entityChanged: boolean;
    seenAt: string | null;
    digest: string;
  } | null;
}

export type SamlCertState = 'ok' | 'soon' | 'week' | 'ended' | 'later';

/** Where a certificate stands today: valid, ends within 30 days, within 7 days, or ended. */
export function samlCertState(notAfterIso: string, now: Date = new Date(), notBeforeIso?: string): { state: SamlCertState; days: number } {
  if (notBeforeIso !== undefined && Date.parse(notBeforeIso) > now.getTime()) return { state: 'later', days: 0 };
  const ms = Date.parse(notAfterIso) - now.getTime();
  const days = Math.floor(ms / 86_400_000);
  if (ms < 0) return { state: 'ended', days };
  return { state: days <= 7 ? 'week' : days <= 30 ? 'soon' : 'ok', days };
}

/** The certificates sorted by the day they end, the last one first (the one that keeps sign-in working longest). */
export function samlCertsByEnd<T extends { fingerprint: string; notAfter: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => Date.parse(b.notAfter) - Date.parse(a.notAfter));
}

/** A certificate fingerprint as a short, readable start (the first 8 pairs). */
export function samlFingerprintShort(fp: string): string {
  return fp.split(':').slice(0, 8).join(':');
}

/** The tone for the worst certificate state of a method: whether sign-in is about to stop. Looks at the last one to end. */
export function samlCertsTone(list: Array<{ notAfter: string; notBefore?: string }>, now: Date = new Date()): 'ok' | 'warn' | 'bad' {
  // Only certificates valid now keep sign-in working; one that starts later does not count.
  const current = list.filter((c) => c.notBefore === undefined || Date.parse(c.notBefore) <= now.getTime());
  if (current.length === 0) return list.length === 0 ? 'ok' : 'bad';
  const last = [...current].sort((a, b) => Date.parse(b.notAfter) - Date.parse(a.notAfter))[0]!;
  const { state } = samlCertState(last.notAfter, now);
  return state === 'ended' ? 'bad' : state === 'ok' ? 'ok' : 'warn';
}

/** How long people stay signed in, and how long their own keys outlast a sign-in. */
export interface SamlLimits {
  limitHours: number;
  keyWindowDays: number;
  defaults: { limitHours: number; keyWindowDays: number };
  ranges: { limitHours: [number, number]; keyWindowDays: [number, number] };
}

export type SamlPresetChoice = 'entra' | 'other';

/** The catalog key for the plain-words line under a checked method. */
export function samlCheckKey(state: SamlCheck['state']): string {
  switch (state) {
    case 'ok':
      return 'adminSignIn.samlCheckOk';
    case 'changed':
      return 'adminSignIn.samlCheckChanged';
    case 'unsafe':
      return 'adminSignIn.samlCheckUnsafe';
    case 'missing_method':
      return 'adminSignIn.samlCheckMissing';
    case 'not_pinned':
      return 'adminSignIn.samlCheckNotPinned';
  }
}

/** Only an unchanged, safe method is shown as fine; every other state asks for the admin's attention. */
export function samlCheckTone(state: SamlCheck['state']): 'ok' | 'warn' | 'bad' {
  if (state === 'ok') return 'ok';
  if (state === 'not_pinned') return 'warn';
  return 'bad';
}

/**
 * The three values an identity team needs to register this portal, from the sign-in server's address. Null when
 * that address is unknown, so a half address is never shown.
 */
export function samlServiceProvider(
  issuer: string,
  alias: string,
  keycloakEntityId?: string | null,
): { acs: string; entityId: string; metadata: string } | null {
  const base = issuer.replace(/\/+$/, '');
  if (base === '') return null;
  return {
    acs: `${base}/broker/${alias}/endpoint`,
    entityId: keycloakEntityId || base,
    metadata: `${base}/broker/${alias}/endpoint/descriptor`,
  };
}

/** What to do next, for the states that need an action. Null when there is nothing to do. */
export function samlNextKey(state: SamlCheck['state']): string | null {
  switch (state) {
    case 'changed':
      return 'adminSignIn.samlNextChanged';
    case 'unsafe':
      return 'adminSignIn.samlNextUnsafe';
    default:
      return null;
  }
}

/** A certificate change waits for the admin, or the last certificate is about to end or has ended. */
export function samlCertsNeedAttention(c: Pick<SamlCheck, 'certificates' | 'certWatch'>, now: Date = new Date()): boolean {
  return c.certWatch?.pending != null || c.certWatch?.refused != null || samlCertsTone(c.certificates ?? [], now) !== 'ok';
}

/** The aliases whose check needs the admin's attention: anything but ok. */
export function samlNeedsAttention(checks: SamlCheck[]): Set<string> {
  return new Set(checks.filter((c) => c.state !== 'ok' || c.authTimeMissing === true || c.aliasClaimMissing === true).map((c) => c.alias));
}

/** Pins whose method is gone from the sign-in server, which have no row in the list. */
export function samlMissing(checks: SamlCheck[]): string[] {
  return checks.filter((c) => c.state === 'missing_method').map((c) => c.alias);
}

/** The provider type to offer when an unpinned method is first confirmed: Entra when signed assertions are required. */
export function samlDefaultPreset(check: Pick<SamlCheck, 'signedAssertions'>): SamlPresetChoice {
  return check.signedAssertions === true ? 'entra' : 'other';
}

/** What removing a method would do to the people who signed in through it. `stuck` is null when it could not be counted. */
export interface SamlRemovalImpact {
  linked: number | null;
  noEmail: number | null;
  stuck: number | null;
  mailConfigured: boolean;
  partial: boolean;
}

/** What a person decides on when metadata is replaced. */
export interface SamlFactsView {
  entityId: string;
  signOnUrl: string;
  certificates: Array<{ fingerprint: string; notAfter: string }>;
}

/** What the server answered to a replace-metadata request: done, a preview to compare and send back, or an error. */
export type SamlReplaceOutcome =
  | { kind: 'done'; warnings: string[]; signOutError: boolean; signOutUnavailable: boolean }
  | {
      kind: 'confirm';
      digest: string;
      entityIdChanged: boolean;
      required: boolean;
      current: SamlFactsView;
      next: SamlFactsView;
      warnings: string[];
    }
  | { kind: 'error'; message: string | null };

function factsView(v: unknown): SamlFactsView | null {
  const o = (v ?? {}) as Record<string, unknown>;
  if (typeof o.entityId !== 'string' || typeof o.signOnUrl !== 'string' || !Array.isArray(o.certificates)) return null;
  const certificates = (o.certificates as unknown[]).flatMap((c) => {
    const r = (c ?? {}) as Record<string, unknown>;
    return typeof r.fingerprint === 'string' && typeof r.notAfter === 'string' ? [{ fingerprint: r.fingerprint, notAfter: r.notAfter }] : [];
  });
  return { entityId: o.entityId, signOnUrl: o.signOnUrl, certificates };
}

export function samlReplaceOutcome(ok: boolean, body: unknown): SamlReplaceOutcome {
  const b = (body ?? {}) as Record<string, unknown>;
  const warnings = Array.isArray(b.warnings) ? (b.warnings as unknown[]).filter((w): w is string => typeof w === 'string') : [];
  if (!ok) return { kind: 'error', message: typeof b.message === 'string' ? b.message : null };
  if (b.needsConfirm === true) {
    const current = factsView(b.current);
    const next = factsView(b.next);
    if (current && next && typeof b.digest === 'string' && b.digest !== '') {
      return { kind: 'confirm', digest: b.digest, entityIdChanged: b.entityIdChanged === true, required: b.required === true, current, next, warnings };
    }
    return { kind: 'error', message: null };
  }
  if (b.ok === true) {
    return { kind: 'done', warnings, signOutError: b.signOutError === true, signOutUnavailable: b.signOutUnavailable === true };
  }
  return { kind: 'error', message: null };
}

/** The new certificates marked as new or already stored, and the stored ones the new metadata drops. */
export function samlCertDiff(
  current: SamlFactsView['certificates'],
  next: SamlFactsView['certificates'],
): { next: Array<{ fingerprint: string; notAfter: string; isNew: boolean }>; removed: SamlFactsView['certificates'] } {
  const had = new Set(current.map((c) => c.fingerprint));
  const has = new Set(next.map((c) => c.fingerprint));
  return {
    next: next.map((c) => ({ ...c, isNew: !had.has(c.fingerprint) })),
    removed: current.filter((c) => !has.has(c.fingerprint)),
  };
}

/** The ways to recognise a person, by plain name. The names are what the provider sends; nobody has to know them. */
export const SAML_IDENTIFY_CHOICES = [
  { key: 'nameid', name: null, reusable: false, label: 'adminSignIn.samlIdentifyNameId' },
  { key: 'pairwise-id', name: 'urn:oasis:names:tc:SAML:attribute:pairwise-id', reusable: false, label: 'adminSignIn.samlIdentifyPairwise' },
  { key: 'subject-id', name: 'urn:oasis:names:tc:SAML:attribute:subject-id', reusable: false, label: 'adminSignIn.samlIdentifySubject' },
  { key: 'eduPersonUniqueId', name: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.13', reusable: false, label: 'adminSignIn.samlIdentifyUnique' },
  { key: 'eduPersonPrincipalName', name: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.6', reusable: true, label: 'adminSignIn.samlIdentifyEppn' },
  { key: 'other', name: null, reusable: false, label: 'adminSignIn.samlIdentifyOther' },
] as const;

export type SamlIdentifyKey = (typeof SAML_IDENTIFY_CHOICES)[number]['key'];

/** True for an attribute name that looks like an email address: those can be given to someone else later. */
export function samlLooksLikeEmail(name: string): boolean {
  return /mail/i.test(name) || name.trim() === 'urn:oid:0.9.2342.19200300.100.1.3';
}

/**
 * The attribute name to send for a choice: null for the ID sent with the sign-in, the name for a listed attribute, or the
 * typed name for "another attribute". Undefined while "another attribute" has no usable name yet.
 */
export function samlIdentifyValue(choice: SamlIdentifyKey, custom: string): string | null | undefined {
  if (choice === 'nameid') return null;
  if (choice === 'other') {
    const n = custom.trim();
    return n === '' || /\s/.test(n) || n.length > 255 || samlLooksLikeEmail(n) ? undefined : n;
  }
  return SAML_IDENTIFY_CHOICES.find((c) => c.key === choice)!.name;
}

/** The plain name for a stored attribute: a listed one by its label key, any other as typed. */
export function samlIdentifyLabelKey(attribute: string | null | undefined): string | null {
  if (!attribute) return null;
  return SAML_IDENTIFY_CHOICES.find((c) => c.name === attribute)?.label ?? null;
}

/** Whether the background sign-out still has work to do, so the page should keep looking. */
export function samlSignOutActive(w: Pick<SamlCertWatch, 'signOut'> | undefined): boolean {
  const st = w?.signOut?.state;
  return st === 'waiting' || st === 'running' || st === 'stalled';
}
