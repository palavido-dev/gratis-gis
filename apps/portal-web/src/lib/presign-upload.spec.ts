// SPDX-License-Identifier: AGPL-3.0-or-later
import { PresignUploadError, presignErrorText, presignUpload } from './presign-upload';

const refuse = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('presignUpload refusals', () => {
  it('marks a storage limit refusal and keeps it non-retryable', async () => {
    const err = await presignUpload({
      kind: 'item-file',
      contentType: 'text/plain',
      sizeBytes: 10,
      fetchImpl: refuse(413, {
        statusCode: 413,
        code: 'storage_limit_reached',
        message: 'Storage is full. Free up space or ask for more to upload.',
      }),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PresignUploadError);
    const refused = err as PresignUploadError;
    expect(refused.storageFull).toBe(true);
    expect(refused.status).toBe(413);
    expect(refused.retryable).toBe(false);
  });

  it('does not mark any other refusal', async () => {
    const err = (await presignUpload({
      kind: 'item-file',
      contentType: 'text/plain',
      sizeBytes: 10,
      fetchImpl: refuse(400, { message: 'File is too large' }),
    }).catch((e: unknown) => e)) as PresignUploadError;
    expect(err.storageFull).toBe(false);
    const tooLarge = (await presignUpload({
      kind: 'item-file',
      contentType: 'text/plain',
      sizeBytes: 10,
      fetchImpl: refuse(413, { message: 'Payload too large' }),
    }).catch((e: unknown) => e)) as PresignUploadError;
    expect(tooLarge.storageFull).toBe(false);
  });
});

describe('presignErrorText', () => {
  const t = (key: string) => `[${key}]`;
  it('uses the translated sentence for a full storage refusal', () => {
    expect(presignErrorText(new PresignUploadError('x', 413, true), t, 'f')).toBe(
      '[storageLimit.uploadRefused]',
    );
  });
  it('keeps the server sentence for anything else', () => {
    expect(presignErrorText(new PresignUploadError('File is too large', 400), t, 'f')).toBe(
      'File is too large',
    );
    expect(presignErrorText(new Error('Network down'), t, 'f')).toBe('Network down');
    expect(presignErrorText('boom', t, 'fallback')).toBe('fallback');
  });
});
