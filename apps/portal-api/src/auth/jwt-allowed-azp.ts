// SPDX-License-Identifier: AGPL-3.0-or-later
import { UnauthorizedException } from '@nestjs/common';

/**
 * Keycloak clients whose access tokens may call portal-api
 * (SEC-jwt-aud). Keycloak does not set `aud` on access tokens by
 * default, so we allowlist `azp` (authorized party / client id)
 * instead of passport-jwt's `audience` option, which would reject
 * every token that omits `aud`.
 *
 * Keep in sync with the Clients table in docs/auth-model.md and the
 * realm templates under infra/keycloak/.
 */
export const DEFAULT_JWT_ALLOWED_AZP: readonly string[] = Object.freeze([
  'portal-web',
  'field-app',
  'qgis-plugin',
]);

/** Client added to the default list when `ENABLE_ARCGIS_PRO_ADDIN` is on. */
export const ARCGIS_PRO_ADDIN_AZP = 'arcgis-pro-addin';

/** True when the opt-in setting for the ArcGIS Pro add-in client is on (`1`, `true` or `yes`). */
export function arcgisProAddinEnabled(
  raw: string | undefined = process.env.ENABLE_ARCGIS_PRO_ADDIN,
): boolean {
  return ['1', 'true', 'yes'].includes((raw ?? '').trim().toLowerCase());
}

/** The default list, plus the add-in client when it is switched on. */
function defaultAllowed(addin: boolean): string[] {
  return addin ? [...DEFAULT_JWT_ALLOWED_AZP, ARCGIS_PRO_ADDIN_AZP] : [...DEFAULT_JWT_ALLOWED_AZP];
}

/**
 * Parse `JWT_ALLOWED_AZP` (comma-separated client ids). Empty /
 * unset falls back to {@link DEFAULT_JWT_ALLOWED_AZP}. Whitespace
 * around entries is trimmed; empty segments are dropped.
 */
export function parseJwtAllowedAzp(
  raw: string | undefined = process.env.JWT_ALLOWED_AZP,
  addin: boolean = arcgisProAddinEnabled(),
): ReadonlySet<string> {
  if (raw === undefined || raw.trim() === '') {
    return new Set(defaultAllowed(addin));
  }
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return new Set(ids.length > 0 ? ids : defaultAllowed(addin));
}

/**
 * A warning for the operator when `ENABLE_ARCGIS_PRO_ADDIN` is on but an
 * explicit `JWT_ALLOWED_AZP` list leaves the add-in client out, which
 * makes the portal refuse every add-in token with a 401. An explicit
 * list is a deliberate restriction, so it is never widened for you:
 * the fix is to add the client to the list. Null when nothing is wrong.
 */
export function addinAzpWarning(
  raw: string | undefined = process.env.JWT_ALLOWED_AZP,
  addin: boolean = arcgisProAddinEnabled(),
): string | null {
  if (!addin) return null;
  if (parseJwtAllowedAzp(raw, addin).has(ARCGIS_PRO_ADDIN_AZP)) return null;
  return (
    `ENABLE_ARCGIS_PRO_ADDIN is on, but JWT_ALLOWED_AZP does not list ` +
    `${ARCGIS_PRO_ADDIN_AZP}, so the ArcGIS Pro add-in will get 401 on every call. ` +
    `Add ${ARCGIS_PRO_ADDIN_AZP} to JWT_ALLOWED_AZP, or leave it empty to use the defaults.`
  );
}

/**
 * Refuse tokens whose `azp` is missing or not on the allowlist.
 * A token from an unknown realm client (or a leaked client that is
 * not one of the portal fronts) must not authenticate to the API.
 */
export function assertAllowedAzp(
  azp: unknown,
  allowed: ReadonlySet<string> = parseJwtAllowedAzp(),
): void {
  if (typeof azp !== 'string' || azp.length === 0 || !allowed.has(azp)) {
    throw new UnauthorizedException('JWT azp is not an allowed client');
  }
}
