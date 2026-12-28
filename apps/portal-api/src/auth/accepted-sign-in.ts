// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who keeps the record of accepted sign-ins per sign-in method. The record
 * lives on the method in Keycloak, which the admin module owns, while the
 * token check sits in the auth module and cannot import it. The admin
 * service registers itself here when it starts.
 */
type Recorder = (alias: string, signedInAtSeconds: number) => Promise<void>;

let recorder: Recorder | null = null;

export function setAcceptedSignInRecorder(r: Recorder | null): void {
  recorder = r;
}

/**
 * Note that the portal accepted a sign-in through this method. Never slows or
 * fails the request: the record is best effort and is tried again on a later
 * request.
 */
export function noteAcceptedSignIn(alias: string | null, signedInAtSeconds: number | null | undefined): void {
  if (alias === null || recorder === null || typeof signedInAtSeconds !== 'number') return;
  void recorder(alias, signedInAtSeconds).catch(() => undefined);
}
