// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs once when the server starts.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { checkTenantScheme } = await import('./lib/tenant-scheme-check');
  const result = checkTenantScheme();
  if (result.warning) console.warn(result.warning);
  if (!result.ok) throw new Error(result.error);
}
