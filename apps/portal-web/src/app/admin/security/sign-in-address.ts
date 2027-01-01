// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PortalInfo } from '@gratis-gis/shared-types';

/**
 * The sign-in server's own address (its realm), from the portal-info document, or '' when the document did not
 * carry a usable one. It is typed against the real document, so reading a field that is not there is a compile
 * error. Only an http or https address counts; anything else is treated as missing.
 */
export function signInAddressOf(info: Pick<PortalInfo, 'auth'> | null | undefined): string {
  const raw = info?.auth?.issuer;
  if (typeof raw !== 'string') return '';
  const address = raw.trim().replace(/\/+$/, '');
  try {
    const u = new URL(address);
    return u.protocol === 'https:' || u.protocol === 'http:' ? address : '';
  } catch {
    return '';
  }
}

/** Where the provider sends people back to after they sign in there. Null when the sign-in address is unknown. */
export function redirectAddress(issuer: string, alias: string): string | null {
  const base = issuer.replace(/\/+$/, '');
  return base === '' ? null : `${base}/broker/${alias}/endpoint`;
}

/** An address that is not https. Microsoft accepts it only for localhost. */
export function isPlainHttp(address: string): boolean {
  return address.startsWith('http:');
}
