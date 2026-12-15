// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';

import { ScriptsService } from './scripts.service.js';

describe('ScriptsService.getRun', () => {
  const full = {
    id: 'r1',
    scriptId: 's1',
    state: 'succeeded',
    trigger: 'manual',
    exitCode: 0,
    error: null,
    createdAt: new Date(0),
    startedAt: new Date(0),
    finishedAt: new Date(0),
    log: 'secret log',
    sourceSnapshot: 'print(1)',
    notebook: null,
  };

  function setup(canSee: boolean, canEdit = true) {
    const findFirst = jest.fn(async (args: { select?: unknown }) =>
      args.select ? { scriptId: full.scriptId } : full,
    );
    const items = {
      get: jest.fn(async () => {
        if (!canSee) throw new NotFoundException('Item not found');
        return { id: 's1', type: 'script' };
      }),
    };
    const svc = new ScriptsService(
      { scriptRun: { findFirst } } as never,
      items as never,
      { canEdit: () => canEdit } as never,
    );
    return { svc, findFirst };
  }

  it('reads only the script id until the caller is known to see the script', async () => {
    const { svc, findFirst } = setup(false);
    await expect(svc.getRun({ id: 'u1' } as never, 'r1')).rejects.toThrow('Run not found.');
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst.mock.calls[0]![0]).toEqual({
      where: { id: 'r1' },
      select: { scriptId: true },
    });
  });

  it('refuses the log, source and notebook to a caller who can see the script but not edit it', async () => {
    const { svc, findFirst } = setup(true, false);
    await expect(svc.getRun({ id: 'u1' } as never, 'r1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('returns the whole run to a caller who can edit the script', async () => {
    const { svc } = setup(true);
    const out = await svc.getRun({ id: 'u1' } as never, 'r1');
    expect(out.log).toBe('secret log');
  });
});
