// SPDX-License-Identifier: AGPL-3.0-or-later

/** What the server lists for one service account. */
export interface ServiceAccount {
  id: string;
  name: string;
  username: string;
  note: string | null;
  role: 'viewer' | 'contributor';
  disabled: boolean;
  createdAt: string;
  contact: { id: string; name: string; state: 'active' | 'disabled' | 'removed' } | null;
  activeKeys: number;
  lastUsedAt: string | null;
  flags: Array<'contact_disabled' | 'contact_removed' | 'no_contact' | 'no_keys' | 'unused_90_days'>;
  ownedItems: number;
  ownedGroups: number;
}

export interface ServiceKey {
  id: string;
  name: string;
  prefix: string;
  readOnly: boolean;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  madeBy: { id: string; name: string; active: boolean } | null;
}

/** The catalog key for a flag's badge. */
export function flagKey(flag: ServiceAccount['flags'][number]): string {
  return `adminService.flag.${flag}`;
}

/** Whether the account's contact should be replaced (gone, off or never set). */
export function needsNewContact(a: Pick<ServiceAccount, 'flags'>): boolean {
  return a.flags.some((f) => f === 'contact_disabled' || f === 'contact_removed' || f === 'no_contact');
}
