// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import { ApiKeysController } from './api-keys.controller.js';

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
});
