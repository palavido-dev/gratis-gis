// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Logger } from '@nestjs/common';

/**
 * Whether this install serves one organization or many.
 *
 * `single` is the self-hosted default and behaves exactly as before
 * this switch existed. `multi` turns on the hosted (Cloud) behaviour.
 * Unset or empty is `single`, so a self-hosted install needs no setting.
 * Any other value must be `single` or `multi` (case and surrounding
 * space ignored). A typo such as `mutli` stops the process at startup
 * instead of quietly running without tenant isolation.
 */
export type TenancyMode = 'single' | 'multi';

let cached: TenancyMode | undefined;

function readMode(raw: string | undefined): TenancyMode {
  const v = raw?.trim().toLowerCase() ?? '';
  if (v === '' || v === 'single') return 'single';
  if (v === 'multi') return 'multi';
  throw new Error(
    `GRATIS_TENANCY is "${raw}". It must be "single" or "multi", or left unset (the same as "single").`,
  );
}

/**
 * Settings that only the hosted service uses. With one of them set
 * while the mode is `single`, the process would run without row-level
 * security stamping, host routing or org caps on an install meant to
 * have them. That is nearly always a service that missed
 * `GRATIS_TENANCY=multi`, so it is an error, not a quiet fallback.
 */
const HOSTED_ONLY_SETTINGS = ['CLOUD_BASE_DOMAIN', 'SYSTEM_DATABASE_URL', 'OPERATOR_API_TOKEN_SHA256'];

/**
 * Throws when the settings contradict each other. Pure over `env` so it
 * can be tested without touching the real environment.
 */
export function assertTenancyConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (readMode(env.GRATIS_TENANCY) === 'multi') return;
  const stray = HOSTED_ONLY_SETTINGS.filter((k) => (env[k] ?? '').trim() !== '');
  if (stray.length > 0) {
    throw new Error(
      `${stray.join(', ')} ${stray.length === 1 ? 'is' : 'are'} set, but GRATIS_TENANCY is not "multi". ` +
        'These settings are for the hosted service. Set GRATIS_TENANCY=multi on this service too, ' +
        'or remove them.',
    );
  }
}

/**
 * The tenancy mode, read from `GRATIS_TENANCY` on first use and kept
 * for the life of the process. Changing the variable needs a restart.
 */
export function tenancyMode(): TenancyMode {
  if (cached === undefined) cached = readMode(process.env.GRATIS_TENANCY);
  return cached;
}

export function isMultiTenant(): boolean {
  return tenancyMode() === 'multi';
}

/**
 * Read the mode, check it against the other settings and write it to the log. Each process entry point
 * calls this once at startup so the mode a process runs in is visible
 * in its first lines of output.
 */
export function logTenancyMode(logger: Pick<Logger, 'log'>): TenancyMode {
  const mode = tenancyMode();
  assertTenancyConfig();
  logger.log(`Tenancy mode: ${mode}`);
  return mode;
}

/** Tests only: forget the cached mode so the next read sees the env. */
export function resetTenancyModeForTests(): void {
  cached = undefined;
}
