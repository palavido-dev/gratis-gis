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

/** The three values an identity team needs to register this portal, from the sign-in server's address. */
export function samlServiceProvider(
  issuer: string,
  alias: string,
  keycloakEntityId?: string | null,
): { acs: string; entityId: string; metadata: string } {
  const base = issuer.replace(/\/$/, '');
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

/** The aliases whose check needs the admin's attention: anything but ok. */
export function samlNeedsAttention(checks: SamlCheck[]): Set<string> {
  return new Set(checks.filter((c) => c.state !== 'ok' || c.authTimeMissing === true).map((c) => c.alias));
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

/** What the server answered to a replace-metadata request: done, needs the admin to accept a new provider ID, or an error. */
export type SamlReplaceOutcome =
  | { kind: 'done'; warnings: string[] }
  | { kind: 'confirm'; currentEntityId: string; newEntityId: string; warnings: string[] }
  | { kind: 'error'; message: string | null };

export function samlReplaceOutcome(ok: boolean, body: unknown): SamlReplaceOutcome {
  const b = (body ?? {}) as Record<string, unknown>;
  const warnings = Array.isArray(b.warnings) ? (b.warnings as unknown[]).filter((w): w is string => typeof w === 'string') : [];
  if (!ok) return { kind: 'error', message: typeof b.message === 'string' ? b.message : null };
  if (b.needsConfirm === true && typeof b.currentEntityId === 'string' && typeof b.newEntityId === 'string') {
    return { kind: 'confirm', currentEntityId: b.currentEntityId, newEntityId: b.newEntityId, warnings };
  }
  if (b.ok === true) return { kind: 'done', warnings };
  return { kind: 'error', message: null };
}
