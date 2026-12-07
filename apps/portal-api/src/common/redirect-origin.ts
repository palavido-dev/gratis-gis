// SPDX-License-Identifier: AGPL-3.0-or-later
import { currentBaseUrl, currentHost } from './tenant-host.js';

/**
 * The origin the sign-in page must send the admin back to: the address
 * of the org the request came in on when requests are routed by
 * address, else the configured portal address. Null when neither is
 * known, so the caller refuses instead of accepting any address.
 */
export function expectedRedirectOrigin(): string | null {
  const portalBase = process.env.PORTAL_BASE_URL?.trim();
  const publicUrl = process.env.PUBLIC_URL?.trim();
  let base: string;
  if (currentHost() || portalBase) base = currentBaseUrl();
  else if (publicUrl) base = publicUrl;
  else return null;
  try {
    return new URL(base).origin;
  } catch {
    return null;
  }
}
