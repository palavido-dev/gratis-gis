// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ClientConfig } from 'pg';

/** How long one query on a leader lock connection may take. */
export const LEADER_QUERY_TIMEOUT_MS = 10_000;

/**
 * Settings for the long-lived connection that holds a leader advisory
 * lock (cron and job workers). Without TCP keepalive and a timeout, a
 * half-dead connection (a network drop that never closes the socket)
 * can keep the lock on the server while `SELECT 1` on the client hangs
 * forever, so the leader never notices and no other worker can take
 * over (#946).
 *
 *  - `keepAlive` makes the OS probe an idle socket and drop it when the
 *    peer is gone, which ends the server session and frees the lock.
 *  - `query_timeout` makes a hung liveness check reject, so the service
 *    demotes itself and reconnects.
 *  - `statement_timeout` stops the server side of a stuck statement.
 *  - `connectionTimeoutMillis` bounds a connect that never answers.
 */
export function leaderClientConfig(connectionString: string | undefined): ClientConfig {
  return {
    connectionString,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    query_timeout: LEADER_QUERY_TIMEOUT_MS,
    statement_timeout: LEADER_QUERY_TIMEOUT_MS,
    connectionTimeoutMillis: LEADER_QUERY_TIMEOUT_MS,
  };
}
