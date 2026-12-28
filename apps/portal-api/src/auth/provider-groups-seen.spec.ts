// SPDX-License-Identifier: AGPL-3.0-or-later
import { recordGroupsSeen } from './provider-groups-seen.js';

function fakePrisma(known = 0) {
  return {
    providerGroupSeen: {
      count: jest.fn(async () => known),
      createMany: jest.fn(async () => ({ count: 1 })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
}

describe('recordGroupsSeen', () => {
  it('stores each group id once and ignores blanks', async () => {
    const p = fakePrisma();
    await recordGroupsSeen(p as never, 'org-a', 'entra', ['g2', 'g1', 'g1', ' ', '']);
    expect(p.providerGroupSeen.createMany).toHaveBeenCalledWith({
      data: [
        { orgId: 'org-a', alias: 'entra', groupId: 'g1' },
        { orgId: 'org-a', alias: 'entra', groupId: 'g2' },
      ],
      skipDuplicates: true,
    });
  });

  it('writes the same set from the same method only once in a while', async () => {
    const p = fakePrisma();
    await recordGroupsSeen(p as never, 'org-b', 'entra', ['x']);
    await recordGroupsSeen(p as never, 'org-b', 'entra', ['x']);
    expect(p.providerGroupSeen.createMany).toHaveBeenCalledTimes(1);
  });

  it('stops adding groups past the cap but still marks known ones as seen', async () => {
    const p = fakePrisma(1000);
    await recordGroupsSeen(p as never, 'org-c', 'entra', ['y']);
    expect(p.providerGroupSeen.createMany).not.toHaveBeenCalled();
    expect(p.providerGroupSeen.updateMany).toHaveBeenCalled();
  });

  it('does nothing for a sign-in with no groups, and never throws', async () => {
    const p = fakePrisma();
    await recordGroupsSeen(p as never, 'org-d', 'entra', []);
    expect(p.providerGroupSeen.count).not.toHaveBeenCalled();
    await expect(recordGroupsSeen({} as never, 'org-e', 'entra', ['z'])).resolves.toBeUndefined();
  });
});
