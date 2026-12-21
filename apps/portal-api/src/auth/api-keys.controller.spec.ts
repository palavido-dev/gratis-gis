// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { ApiKeysController, CreateApiKeyDto } from './api-keys.controller.js';

describe('ApiKeysController', () => {
  const svc = { list: jest.fn(), create: jest.fn(), revoke: jest.fn() };
  const ctl = new ApiKeysController(svc as never);
  const session = { id: 'm1', authKind: 'custom_session' } as never;

  it('refuses a session made at a custom domain for every key operation', () => {
    expect(() => ctl.list(session)).toThrow(ForbiddenException);
    expect(() => ctl.create(session, { name: 'k' } as never)).toThrow(ForbiddenException);
    expect(() => ctl.revoke(session, 'id')).toThrow(ForbiddenException);
    expect(svc.create).not.toHaveBeenCalled();
  });

  describe('expiresInDays validation', () => {
    const errorsFor = (expiresInDays: unknown) =>
      validate(plainToInstance(CreateApiKeyDto, { name: 'k', expiresInDays }));

    it.each([1, 7, 45, 730, null])('accepts %s', async (v) => {
      expect(await errorsFor(v)).toHaveLength(0);
    });

    it('accepts an omitted expiry (until revoked)', async () => {
      expect(await validate(plainToInstance(CreateApiKeyDto, { name: 'k' }))).toHaveLength(0);
    });

    it.each([0, -1, 731, 1.5, '5', 'soon'])('rejects %s', async (v) => {
      expect((await errorsFor(v)).length).toBeGreaterThan(0);
    });
  });
});
