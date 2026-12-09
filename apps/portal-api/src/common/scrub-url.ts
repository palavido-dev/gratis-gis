// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Take credentials out of a web address: a user and password in the
 * address, and query values that carry a token or key. Shared by the app
 * package and the ArcGIS export, so one list decides what is a secret.
 */
const SECRET_QUERY_PARAM =
  /^(token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|auth|authorization|secret|client[_-]?secret|password|passwd|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token)$/i;

export function scrubUrl(value: string, opts: { template?: boolean } = {}): { value: string; changed: boolean } {
  // A tile address holds {z}/{x}/{y}; URL would percent-encode them, so park them.
  const parked = opts.template ? value.replace(/\{(\w+)\}/g, '__GG_$1__') : value;
  const r = scrubParked(parked);
  if (!opts.template) return r;
  return { value: r.value.replace(/__GG_(\w+?)__/g, '{$1}'), changed: r.changed };
}

function scrubParked(value: string): { value: string; changed: boolean } {
  if (!/^https?:\/\//i.test(value)) return { value, changed: false };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { value, changed: false };
  }
  let changed = false;
  if (url.username !== '' || url.password !== '') {
    url.username = '';
    url.password = '';
    changed = true;
  }
  for (const name of [...url.searchParams.keys()]) {
    if (SECRET_QUERY_PARAM.test(name)) {
      url.searchParams.delete(name);
      changed = true;
    }
  }
  if (!changed) return { value, changed: false };
  // `URL` would add a trailing slash to a bare origin; keep what was written.
  let out = url.toString();
  if (!value.slice(value.indexOf('//') + 2).includes('/') && out.endsWith('/') && !value.endsWith('/')) {
    out = out.slice(0, -1);
  }
  return { value: out, changed: true };
}

