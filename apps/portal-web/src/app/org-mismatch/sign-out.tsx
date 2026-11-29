// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { federatedSignOut } from '@/components/user-menu';

export function MismatchSignOut({ label }: { label: string }) {
  return (
    <button
      type="button"
      onClick={() => void federatedSignOut()}
      className="underline hover:text-ink-0"
    >
      {label}
    </button>
  );
}
