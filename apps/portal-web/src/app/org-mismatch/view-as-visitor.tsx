// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { signOut } from 'next-auth/react';

/**
 * Ends the session at this address only, then opens the landing page
 * as a visitor. Session cookies are host-only, so other organizations
 * stay signed in, and the identity provider's own session is left
 * alone (no federated logout) so a switch back is one click.
 */
export function ViewAsVisitor({ label }: { label: string }) {
  return (
    <button
      type="button"
      onClick={() => {
        void (async () => {
          try {
            await signOut({ redirect: false });
          } catch {
            // The cookie may be stale; the landing page still loads.
          }
          window.location.assign('/');
        })();
      }}
      className="underline hover:text-ink-0"
    >
      {label}
    </button>
  );
}
