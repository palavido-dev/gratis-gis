// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConsentScreen } from './consent-screen';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Connect an AI assistant', referrer: 'no-referrer' as const };

/**
 * Where an AI assistant sends a person to approve a connection. The
 * sign-in wall in front of it returns the person here with the request
 * intact. The page asks the API about the parked request and nothing
 * else in the address is trusted or shown.
 */
export default function ConnectAuthorizePage() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <ConsentScreen />
    </div>
  );
}
