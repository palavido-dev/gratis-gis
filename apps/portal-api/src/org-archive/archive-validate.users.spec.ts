// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseUsers } from './archive-validate.js';

const base = { id: '3f2b8a1e-9c4d-4e6a-8b7f-1a2b3c4d5e6f', username: 'svc.x.aaaaaa', email: 'service-1@local.gratisgis', fullName: 'X', orgRole: 'admin', createdAt: '2026-12-30T00:00:00.000Z' };

describe('archive users: kind', () => {
  it('reads an older archive as people', () => {
    expect(parseUsers([base])[0]).toMatchObject({ kind: 'person', serviceNote: null });
  });
  it('reads a service account with its note', () => {
    expect(parseUsers([{ ...base, kind: 'service', serviceNote: 'nightly job' }])[0]).toMatchObject({ kind: 'service', serviceNote: 'nightly job' });
  });
  it('reads the contact of a service account when the archive names one', () => {
    expect(parseUsers([{ ...base, kind: 'service', serviceContactId: '4f2b8a1e-9c4d-4e6a-8b7f-1a2b3c4d5e6f' }])[0]!.serviceContactId).toBe('4f2b8a1e-9c4d-4e6a-8b7f-1a2b3c4d5e6f');
    expect(parseUsers([base])[0]!.serviceContactId).toBeNull();
  });
  it('refuses an unknown kind', () => {
    expect(() => parseUsers([{ ...base, kind: 'robot' }])).toThrow();
  });
});
