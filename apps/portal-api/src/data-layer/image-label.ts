// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Readable } from 'node:stream';

import { imageBytesMatch } from './image-magic.js';

/** What the picture check needs from storage. */
export interface HeadReader {
  streamObject(
    key: string,
    owner: { orgId: string },
    range?: string,
  ): Promise<{ body: Readable }>;
}

/** The label a file that does not start like a picture is recorded under. */
export const PLAIN_FILE_MIME = 'application/octet-stream';

/** Longest one first-bytes read may take. */
const READ_LIMIT_MS = 2000;

/**
 * The label to record for a stored file. A file labelled as a picture
 * that does not start like one is recorded as a plain file; the file
 * itself is never refused, changed or deleted. Anything that cannot be
 * checked (a read that fails or runs long, a label that is not a
 * picture) keeps the label it was sent with, as before.
 */
export async function labelForStoredFile(
  storage: HeadReader,
  key: string,
  owner: { orgId: string },
  mime: string,
  warn?: (message: string) => void,
): Promise<string> {
  if (!/^image\//i.test(mime)) return mime;
  try {
    const head = await withLimit(readHead(storage, key, owner), READ_LIMIT_MS);
    if (head.length > 0 && !imageBytesMatch(mime, head)) {
      warn?.(`Attachment ${key} says ${mime} but does not start like a picture; recorded as a plain file.`);
      return PLAIN_FILE_MIME;
    }
  } catch {
    // keep the label as sent
  }
  return mime;
}

async function readHead(storage: HeadReader, key: string, owner: { orgId: string }): Promise<Buffer> {
  const got = await storage.streamObject(key, owner, 'bytes=0-63');
  const chunks: Buffer[] = [];
  for await (const chunk of got.body) {
    chunks.push(Buffer.from(chunk as Buffer));
    if (chunks.reduce((n, c) => n + c.length, 0) >= 64) break;
  }
  got.body.destroy?.();
  return Buffer.concat(chunks);
}

function withLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
