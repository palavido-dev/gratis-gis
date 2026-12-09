// SPDX-License-Identifier: AGPL-3.0-or-later
import { LEADER_QUERY_TIMEOUT_MS, leaderClientConfig } from './leader-client.js';

describe('leaderClientConfig (#946)', () => {
  it('turns on keepalive and bounds every query and the connect', () => {
    const c = leaderClientConfig('postgres://x/y');
    expect(c.connectionString).toBe('postgres://x/y');
    expect(c.keepAlive).toBe(true);
    expect(c.keepAliveInitialDelayMillis).toBeGreaterThan(0);
    expect(c.query_timeout).toBe(LEADER_QUERY_TIMEOUT_MS);
    expect(c.statement_timeout).toBe(LEADER_QUERY_TIMEOUT_MS);
    expect(c.connectionTimeoutMillis).toBe(LEADER_QUERY_TIMEOUT_MS);
  });
});
