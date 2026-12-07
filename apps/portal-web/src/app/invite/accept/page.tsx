// SPDX-License-Identifier: AGPL-3.0-or-later
import { AcceptInvite } from './accept-invite';

export const dynamic = 'force-dynamic';

// The code is in the address: never pass it on in a Referer header.
export const metadata = { referrer: 'no-referrer' as const };

/**
 * The page an invitation e-mail links to, at the organization's own
 * address. The sign-in wall in front of it sends a signed-out visitor
 * to sign in and back here with the code intact.
 */
export default function AcceptInvitePage() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <AcceptInvite />
    </div>
  );
}
