// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What an exported app must never carry (#856): credentials, and
 * anything that names a person on the install it came from.
 *
 * The app's own data is trusted to hold none of these, and normally it
 * holds none, but an app is free-form JSON that people and scripts have
 * written into for years, so the export checks instead of assuming. It
 * runs again on import, because a package is a file anyone can edit.
 *
 * Two rules:
 *
 * - A property whose NAME says it is a credential or a person is removed
 *   wherever it sits. Names are compared with case, dashes and
 *   underscores ignored, and whole, so `layerKey` is not caught by
 *   `key`.
 * - A web address loses any query parameter that is a credential and
 *   any user:password part. The address is otherwise kept as written.
 */

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'secret',
  'clientsecret',
  'password',
  'passwd',
  'authorization',
  'bearer',
  'cookie',
  'credential',
  'credentials',
  'anonymousauthortoken',
  'ownerid',
  'createdby',
  'updatedby',
  'editorid',
  'sourceeditedby',
  'userid',
  'username',
  'email',
  'useremail',
]);

const SECRET_QUERY_PARAM =
  /^(token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|auth|authorization|secret|client[_-]?secret|password|passwd|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token)$/i;

const MAX_DEPTH = 64;

function normalizeKey(k: string): string {
  return k.toLowerCase().replace(/[-_\s]/g, '');
}

export interface SanitizeReport {
  /** Properties removed because of their name. */
  removedKeys: number;
  /** Credentials taken out of web addresses. */
  scrubbedUrls: number;
}

function scrubUrl(value: string): { value: string; changed: boolean } {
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

/** A deep copy of `data` with credentials and person fields removed. */
export function sanitizeAppValue(data: unknown): { value: unknown; report: SanitizeReport } {
  const report: SanitizeReport = { removedKeys: 0, scrubbedUrls: 0 };
  const visit = (v: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return null;
    if (typeof v === 'string') {
      const s = scrubUrl(v);
      if (s.changed) report.scrubbedUrls += 1;
      return s.value;
    }
    if (Array.isArray(v)) return v.map((x) => visit(x, depth + 1));
    if (v && typeof v === 'object') {
      const out: Array<[string, unknown]> = [];
      // A link to a file item keeps the id and drops the stored address:
      // that address names the install the file lives on, and an import
      // makes its own.
      const isFileLink = (v as { kind?: unknown }).kind === 'file-item';
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (isFileLink && k === 'cachedUrl') continue;
        if (FORBIDDEN_KEYS.has(normalizeKey(k))) {
          report.removedKeys += 1;
          continue;
        }
        out.push([k, visit(x, depth + 1)]);
      }
      // Built from entries so a "__proto__" key stays an ordinary property.
      return Object.fromEntries(out);
    }
    return v;
  };
  return { value: visit(data, 0), report };
}

/** Plain-words notes for what a sanitize pass changed. */
export function sanitizeNotes(report: SanitizeReport): string[] {
  const notes: string[] = [];
  if (report.removedKeys > 0) {
    notes.push(
      `Left out ${report.removedKeys} setting${report.removedKeys === 1 ? '' : 's'} that held a credential or a person's details.`,
    );
  }
  if (report.scrubbedUrls > 0) {
    notes.push(
      `Took a credential out of ${report.scrubbedUrls} web address${report.scrubbedUrls === 1 ? '' : 'es'}. Add it back after import if the address needs one.`,
    );
  }
  return notes;
}
