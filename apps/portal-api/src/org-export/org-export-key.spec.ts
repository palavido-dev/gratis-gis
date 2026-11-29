// SPDX-License-Identifier: AGPL-3.0-or-later
import { isCountedKind } from '../storage/storage-ledger.service.js';
import {
  ObjectKeyRefusedError,
  assertObjectOwner,
  orgOwner,
  parseObjectKey,
  storageKey,
} from '../storage/object-keys.js';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

describe('export object keys', () => {
  it('are org-prefixed, owned by that org only, and never counted against storage', async () => {
    const key = storageKey('org-export', ORG_A);
    expect(parseObjectKey(key)).toMatchObject({ kind: 'org-export', orgId: ORG_A });
    expect(isCountedKind('org-export')).toBe(false);
    const legacy = async () => null;
    await expect(assertObjectOwner(key, orgOwner(ORG_A), legacy)).resolves.toBeUndefined();
    await expect(assertObjectOwner(key, orgOwner(ORG_B), legacy)).rejects.toThrow(
      ObjectKeyRefusedError,
    );
  });
});
