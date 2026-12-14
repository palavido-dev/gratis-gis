// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A sentence the server writes for a person, with a stable code and its
 * numbers so the page can say it in the person's language. The English
 * sentence stays as the fallback for anything that does not know the code
 * (an old page, an API caller, the logs).
 */
export interface MapBookCode {
  code: string;
  params?: Record<string, string | number>;
}

const SEP = '\u0001';

/** Fold a code into the one text column a job keeps its error in. */
export function encodeCoded(english: string, coded?: MapBookCode): string {
  if (!coded) return english;
  return `${SEP}${coded.code}${SEP}${JSON.stringify(coded.params ?? {})}${SEP}${english}`;
}

/** The English sentence, and the code with its numbers when the text carries one. */
export function decodeCoded(text: string | null): { english: string | null; coded?: MapBookCode } {
  if (text === null || !text.startsWith(SEP)) return { english: text };
  const parts = text.split(SEP);
  const [, code, json, ...rest] = parts;
  if (!code || json === undefined) return { english: text.split(SEP).join(' ').trim() };
  let params: Record<string, string | number> = {};
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === 'object') params = parsed as Record<string, string | number>;
  } catch {
    // keep the English sentence
  }
  return { english: rest.join(SEP), coded: { code, params } };
}

/** The body of an HTTP error: the English message plus the code. */
export function codedBody(
  statusCode: number,
  english: string,
  coded: MapBookCode,
): Record<string, unknown> {
  return { statusCode, message: english, code: coded.code, params: coded.params ?? {} };
}
