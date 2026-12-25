// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a failed flag write turns into for the person saving: a "try again" only for a lock or a timeout, the
// real error for anything else, and the real cause in the log either way.

import { ConflictException } from '@nestjs/common';
import { endRepeatOnExposure, isLockOrTimeout } from './move-repeat-db.js';

describe('which errors mean try again', () => {
  it.each([
    [{ code: 'P2028', message: 'x' }, true],
    [{ code: 'P2034', message: 'x' }, true],
    [{ meta: { code: '55P03' }, message: 'x' }, true],
    [{ cause: { code: '40P01' }, message: 'x' }, true],
    [new Error('Unable to start a transaction in the given time.'), true],
    [new Error('canceling statement due to lock timeout'), true],
    [new Error('relation "item" does not exist'), false],
    [{ code: 'P2002', message: 'Unique constraint failed' }, false],
    [null, false],
  ])('%j -> %s', (err, expected) => {
    expect(isLockOrTimeout(err)).toBe(expected);
  });
});

describe('ending the flag when the write fails', () => {
  const prismaFailing = (err: unknown) => ({
    $queryRaw: async () => [{ n: 1 }],
    $transaction: async () => {
      throw err;
    },
  });

  it('answers a conflict for a timeout', async () => {
    await expect(endRepeatOnExposure(prismaFailing(Object.assign(new Error('late'), { code: 'P2028' })) as never, 'i')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('lets any other error through unchanged, so a real failure is not hidden as try again', async () => {
    const real = new Error('relation "item" does not exist');
    await expect(endRepeatOnExposure(prismaFailing(real) as never, 'i')).rejects.toBe(real);
  });
});
