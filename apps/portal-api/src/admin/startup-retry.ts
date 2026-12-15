// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Retry a start-up task that talks to the Keycloak Admin API.
 *
 * Right after a Keycloak upgrade the admin service account can be
 * refused (401 or 403) for a short while: the client scope that
 * Keycloak now requires is assigned by the deploy or bootstrap step,
 * which may run after this process has started. The task then fails
 * once at boot and never runs again until the next restart. This helper
 * tries again with a growing pause for a few minutes, so an install
 * recovers on its own once the scope lands.
 *
 * `attempt` returns true when it is finished (success, or a failure
 * that waiting will not fix) and false when it should be tried again.
 * It runs once straight away; the retries happen after each delay.
 * One line is logged when the first attempt fails and one when the
 * task recovers or the delays run out.
 */

export interface StartupRetryLog {
  log(message: string): void;
  warn(message: string): void;
}

/** Pauses before each retry: about five minutes in all. */
export const STARTUP_RETRY_DELAYS_MS = [
  5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000,
];

/** Whether an error looks like Keycloak refusing the admin token. */
export function isAdminAuthError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown }).status;
    if (status === 401 || status === 403) return true;
    const getStatus = (err as { getStatus?: unknown }).getStatus;
    if (typeof getStatus === 'function') {
      const s = (getStatus as () => number).call(err);
      if (s === 401 || s === 403) return true;
    }
  }
  const text = err instanceof Error ? err.message : String(err);
  return /\b(401|403)\b/.test(text);
}

export async function retryStartupTask(opts: {
  label: string;
  attempt: (retry: boolean) => Promise<boolean>;
  log: StartupRetryLog;
  delaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  beforeRetry?: () => void;
}): Promise<boolean> {
  const delays = opts.delaysMs ?? STARTUP_RETRY_DELAYS_MS;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref();
      }));
  if (await opts.attempt(false)) return true;
  opts.log.warn(
    `${opts.label} failed. Trying again for a few minutes; if Keycloak refused the ` +
      'admin token, this clears once the admin client has its Keycloak scope (run deploy.sh or restart the stack).',
  );
  for (let i = 0; i < delays.length; i++) {
    await sleep(delays[i]!);
    opts.beforeRetry?.();
    if (await opts.attempt(true)) {
      opts.log.log(`${opts.label} succeeded on retry ${i + 1}.`);
      return true;
    }
  }
  opts.log.warn(`${opts.label} still failing after the retries; giving up until the next restart.`);
  return false;
}

/**
 * Run `retryStartupTask`, but resolve as soon as the first attempt has
 * finished. Any retries carry on in the background, so a slow or
 * refused Keycloak never holds up the process from starting.
 */
export async function startStartupTask(
  opts: Parameters<typeof retryStartupTask>[0],
): Promise<void> {
  let firstDone!: () => void;
  const first = new Promise<void>((resolve) => {
    firstDone = resolve;
  });
  const whole = retryStartupTask({
    ...opts,
    attempt: async (retry) => {
      try {
        return await opts.attempt(retry);
      } finally {
        if (!retry) firstDone();
      }
    },
  }).catch((err) => {
    opts.log.warn(`${opts.label} retry stopped: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  });
  await Promise.race([first, whole]);
}
