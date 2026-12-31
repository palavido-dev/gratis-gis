// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The spellings of a username to look up exactly: as typed and in lower case
 * (Keycloak stores usernames in lower case). Never an ILIKE match, where `_`
 * and `%` in a name would act as wildcards and the exemption could land on a
 * different account.
 */
export function exactNameForms(name: string): string[] {
  return [...new Set([name, name.toLowerCase()])];
}
