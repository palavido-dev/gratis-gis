// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * An account whose provider sends no email address carries a placeholder
 * address in the portal's own user table, because that column cannot be
 * empty. No server delivers to it, and nobody may type it as a real address.
 * Every place that mails someone, shows an address, or accepts one goes
 * through these helpers.
 */
export const PLACEHOLDER_EMAIL_DOMAIN = 'local.gratisgis';

/** The address stored for an account with no email. */
export function placeholderEmail(username: string): string {
  return `${username}@${PLACEHOLDER_EMAIL_DOMAIN}`;
}

/** Whether this is a placeholder address (case does not matter). */
export function isPlaceholderEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && email.trim().toLowerCase().endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);
}

/** The address when it can receive mail, otherwise null. */
export function deliverableEmail(email: string | null | undefined): string | null {
  if (typeof email !== 'string') return null;
  const value = email.trim();
  return value.includes('@') && !isPlaceholderEmail(value) ? value : null;
}

/** For `@Matches`: refuses the placeholder domain as a typed address. */
export const NOT_PLACEHOLDER_EMAIL = new RegExp(`^(?!.*@${PLACEHOLDER_EMAIL_DOMAIN.replace('.', '\\.')}\\s*$)`, 'i');
