// SPDX-License-Identifier: AGPL-3.0-or-later
import { isIP } from 'node:net';

import { tenantBaseDomain } from '../operator/operator-config.js';

/**
 * Rules for the web address an organization brings (maps.example.org).
 *
 * Subdomains only for now: at least three labels, so the name can be
 * a CNAME. A bare domain (example.org) cannot be a CNAME, so it is
 * refused here rather than half-supported.
 */

export type CustomHostnameResult =
  | { ok: true; hostname: string }
  | { ok: false; reason: CustomHostnameProblem };

export type CustomHostnameProblem =
  | 'empty'
  | 'invalid'
  | 'ip_address'
  | 'needs_subdomain'
  | 'reserved_domain';

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Name suffixes no org may claim, whatever the install's own domain is. */
const BLOCKED_SUFFIXES = ['localhost', 'local', 'internal', 'test', 'invalid', 'example', 'lan'];

/**
 * Clean up what an admin typed (a pasted URL, capitals, a trailing
 * dot) and check it can be a custom address. Returns the hostname in
 * lower case, or the first thing wrong with it.
 */
export function normalizeCustomHostname(
  input: unknown,
  base: string | null = tenantBaseDomain(),
): CustomHostnameResult {
  if (typeof input !== 'string') return { ok: false, reason: 'empty' };
  let raw = input.trim().toLowerCase();
  if (raw === '') return { ok: false, reason: 'empty' };
  raw = raw.replace(/^https?:\/\//, '');
  // Anything after the host (path, query, port, credentials) means a
  // URL was pasted, not a name. Cut the path and refuse the rest.
  raw = raw.split(/[/?#]/)[0] ?? '';
  raw = raw.replace(/\.$/, '');
  if (raw === '' || /[:@\s]/.test(raw)) {
    return { ok: false, reason: isIP(raw.replace(/^\[|\]$/g, '')) ? 'ip_address' : 'invalid' };
  }
  if (isIP(raw) !== 0) return { ok: false, reason: 'ip_address' };
  if (raw.length > 253) return { ok: false, reason: 'invalid' };
  const labels = raw.split('.');
  if (!labels.every((l) => LABEL.test(l))) return { ok: false, reason: 'invalid' };
  // An all-numeric last label is never a real top-level domain.
  if (/^\d+$/.test(labels[labels.length - 1]!)) return { ok: false, reason: 'invalid' };
  if (labels.length < 2) return { ok: false, reason: 'invalid' };
  if (BLOCKED_SUFFIXES.includes(labels[labels.length - 1]!)) {
    return { ok: false, reason: 'reserved_domain' };
  }
  if (base !== null) {
    const b = base.split(':')[0]!;
    if (raw === b || raw.endsWith(`.${b}`)) return { ok: false, reason: 'reserved_domain' };
  }
  if (labels.length < 3) return { ok: false, reason: 'needs_subdomain' };
  return { ok: true, hostname: raw };
}
