// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { federatedSignOut } from '@/components/user-menu';

/**
 * One button. For a session the provider requirement cut off, it signs out
 * and lands on the sign-in page, which goes straight to the provider.
 * Otherwise it signs out.
 */
export function RefusedActions({
  goesToProvider,
  signOutLabel,
  providerLabel,
}: {
  goesToProvider: boolean;
  signOutLabel: string;
  providerLabel: string;
}) {
  return (
    <div className="mt-4 text-sm">
      <button
        type="button"
        onClick={() => void federatedSignOut(goesToProvider ? '/signin' : undefined)}
        className="rounded-md bg-ink-0 px-4 py-2 text-surface-0"
      >
        {goesToProvider ? providerLabel : signOutLabel}
      </button>
    </div>
  );
}
