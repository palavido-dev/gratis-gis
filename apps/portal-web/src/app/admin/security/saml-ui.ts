// SPDX-License-Identifier: AGPL-3.0-or-later

/** What the server's SAML check says about one method. */
export interface SamlCheck {
  alias: string;
  state: 'ok' | 'changed' | 'unsafe' | 'missing_method' | 'not_pinned';
  problems: string[];
  entityId: string | null;
  preset: 'entra' | 'other' | null;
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
export function samlServiceProvider(issuer: string, alias: string): { acs: string; entityId: string; metadata: string } {
  const base = issuer.replace(/\/$/, '');
  return {
    acs: `${base}/broker/${alias}/endpoint`,
    entityId: base,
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
