// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one rule for an organization's slug (the first label of its
 * address). Everything that accepts or checks a slug uses this file.
 *
 * A slug is 3 to 40 characters: lowercase letters, digits and hyphens,
 * not starting or ending with a hyphen, with no double hyphen. Names
 * the service itself uses are reserved, and so are names that look
 * like them (`adm1n`, `a-u-t-h`, `ap1`).
 */

export const SLUG_MIN = 3;
export const SLUG_MAX = 40;

/** Names the service uses for its own addresses. */
export const RESERVED_SLUGS: readonly string[] = [
  'app',
  'auth',
  'www',
  'api',
  'admin',
  'status',
  'docs',
  'mail',
  'staging',
  'usercontent',
];

/** More names nobody should hold: infrastructure, support and sign-in words. */
export const BLOCKED_SLUGS: readonly string[] = [
  'assets',
  'beta',
  'billing',
  'blog',
  'cdn',
  'cloud',
  'console',
  'dashboard',
  'demo',
  'dev',
  'ftp',
  'gratis',
  'gratisgis',
  'grafana',
  'help',
  'imap',
  'internal',
  'keycloak',
  'localhost',
  'login',
  'logout',
  'metrics',
  'mx',
  'ns1',
  'ns2',
  'operator',
  'pop',
  'portal',
  'preview',
  'register',
  'root',
  'security',
  'signin',
  'signup',
  'smtp',
  'static',
  'storage',
  'support',
  'system',
  'tiles',
  'web',
];

export type SlugProblem =
  'not_text' | 'too_short' | 'too_long' | 'bad_characters' | 'bad_hyphen' | 'reserved';

export type SlugCheck = { ok: true; slug: string } | { ok: false; problem: SlugProblem };

const SHAPE = /^[a-z0-9-]+$/;

/**
 * Fold a slug so look-alikes meet: drop hyphens, swap the digits that
 * stand in for letters, and squeeze repeated letters.
 */
function fold(slug: string): string {
  return slug
    .replace(/-/g, '')
    .replace(/0/g, 'o')
    .replace(/[1!]/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/(.)\1+/g, '$1');
}

const FOLDED_NAMES: ReadonlySet<string> = new Set([...RESERVED_SLUGS, ...BLOCKED_SLUGS].map(fold));

/**
 * Check a slug as given. The caller passes the text as typed; this
 * does not lower-case or trim it, so `Acme` is refused and the caller
 * decides whether to normalize first.
 */
export function checkOrgSlug(raw: unknown): SlugCheck {
  if (typeof raw !== 'string') return { ok: false, problem: 'not_text' };
  if (raw.length < SLUG_MIN) return { ok: false, problem: 'too_short' };
  if (raw.length > SLUG_MAX) return { ok: false, problem: 'too_long' };
  if (!SHAPE.test(raw)) return { ok: false, problem: 'bad_characters' };
  if (raw.startsWith('-') || raw.endsWith('-') || raw.includes('--')) {
    return { ok: false, problem: 'bad_hyphen' };
  }
  if (FOLDED_NAMES.has(fold(raw))) return { ok: false, problem: 'reserved' };
  return { ok: true, slug: raw };
}

export function isValidOrgSlug(raw: unknown): raw is string {
  return checkOrgSlug(raw).ok;
}

/** A sentence for the caller. Says what is wrong, not which name it hit. */
export function slugProblemMessage(problem: SlugProblem): string {
  switch (problem) {
    case 'not_text':
      return 'The slug must be text.';
    case 'too_short':
      return `The slug must be at least ${SLUG_MIN} characters.`;
    case 'too_long':
      return `The slug must be at most ${SLUG_MAX} characters.`;
    case 'bad_characters':
      return 'The slug may use only lowercase letters, digits and hyphens.';
    case 'bad_hyphen':
      return 'The slug may not start or end with a hyphen or hold two hyphens in a row.';
    case 'reserved':
      return 'That slug is not available.';
  }
}
