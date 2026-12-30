// SPDX-License-Identifier: AGPL-3.0-or-later
import { placeholderEmail } from './placeholder-email.js';

/**
 * Service accounts: members an admin makes for a script or an integration. They have no sign-in at all (no
 * Keycloak user, no subject), only keys an admin makes for them, and they are never admins.
 */
export const SERVICE_USERNAME_PREFIX = 'svc.';
export const SERVICE_ROLES = ['viewer', 'contributor'] as const;
export type ServiceRole = (typeof SERVICE_ROLES)[number];

/** The reserved start of a service account's username. People's routes refuse names that start with it. */
export function isServiceUsername(username: string): boolean {
  return username.trim().toLowerCase().startsWith(SERVICE_USERNAME_PREFIX);
}

/** A username for a new service account: the reserved prefix, the name in plain letters, and a short id. */
export function serviceUsername(name: string, id: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  return `${SERVICE_USERNAME_PREFIX}${slug === '' ? 'account' : slug}.${id.replace(/-/g, '').slice(0, 6)}`;
}

/**
 * The address stored on a service account. It can receive no mail and matches no person's address, so nothing is
 * ever mailed to the account and no login can claim the row by address. The contact lives apart from it.
 */
export function serviceEmail(id: string): string {
  return placeholderEmail(`service-${id.replace(/-/g, '').slice(0, 12)}`);
}
