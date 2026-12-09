// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import { StorageService } from './storage.service.js';

const ORG = '00000000-0000-4000-8000-0000000000cc';
const KEY = '5b1f3c3e-9c1e-4d52-8f0a-1d2c3b4a5f60';

function service(env: Record<string, string>): StorageService {
  const cfg = {
    get: <T>(key: string, fallback?: T) => (key in env ? env[key] : fallback),
  } as unknown as ConfigService;
  const svc = new StorageService(cfg);
  (svc as unknown as { bootstrapped: boolean }).bootstrapped = true;
  return svc;
}

const EXTERNAL = {
  STORAGE_MODE: 'external',
  MINIO_ENDPOINT: 'https://s3.example-store.test',
  MINIO_PUBLIC_BASE: 'https://storage.stage1.example.org',
  MINIO_BUCKET: 'portal-files',
  MINIO_ACCESS_KEY: 'AKID',
  MINIO_SECRET_KEY: 'secret',
  S3_REGION: 'us-east-005',
};

describe('outside S3-compatible store (STORAGE_MODE=external)', () => {
  it('signs upload URLs for the store itself, in its region', async () => {
    const svc = service(EXTERNAL);
    const signed = await svc.presignUpload('item-thumb', { orgId: ORG }, 'image/png', 1024);
    const url = new URL(signed.uploadUrl);
    expect(url.origin).toBe('https://s3.example-store.test');
    expect(url.pathname.startsWith('/portal-files/item-thumb/')).toBe(true);
    expect(url.searchParams.get('X-Amz-Credential')).toContain('/us-east-005/s3/');
    // The saved link points at the portal's own storage address, which serves public reads.
    expect(signed.publicUrl.startsWith('https://storage.stage1.example.org/portal-files/item-thumb/')).toBe(true);
  });

  it('keeps the old behaviour with the bundled store', async () => {
    const svc = service({
      MINIO_ENDPOINT: 'http://minio:9000',
      MINIO_PUBLIC_BASE: 'https://storage.example.org',
    });
    const signed = await svc.presignUpload('item-thumb', { orgId: ORG }, 'image/png', 1024);
    expect(new URL(signed.uploadUrl).origin).toBe('https://storage.example.org');
    expect(new URL(signed.uploadUrl).searchParams.get('X-Amz-Credential')).toContain('/us-east-1/s3/');
    expect(svc.isExternalStore).toBe(false);
  });

  it('serves only public kinds with a well formed key', async () => {
    const svc = service(EXTERNAL);
    await expect(svc.streamPublicObject('feature-attachment', `feature-attachment/${KEY}`)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(svc.streamPublicObject('item-thumb', 'item-thumb/../secret')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(svc.streamPublicObject('user-avatar', `item-thumb/${KEY}`)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('names the public kinds exactly as the bucket policy did', () => {
    expect([...StorageService.PUBLIC_KINDS].sort()).toEqual(
      ['group-thumb', 'item-thumb', 'map-icon', 'org-hero', 'user-avatar'],
    );
    for (const kind of StorageService.PUBLIC_KINDS) expect(StorageService.isPrivateKind(kind)).toBe(false);
  });
});
