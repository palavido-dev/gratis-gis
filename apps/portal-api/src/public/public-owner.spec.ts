// SPDX-License-Identifier: AGPL-3.0-or-later
import { publicOwner, publicOwnerName } from './public-owner.js';

describe('publicOwner', () => {
  it('keeps the display name and avatar and drops the login name', () => {
    const out = publicOwner({ id: 'u1', username: 'pat@example.org', fullName: ' Pat Mapper ', avatarUrl: '/a.png' });
    expect(out).toEqual({ id: 'u1', username: 'Pat Mapper', fullName: ' Pat Mapper ', avatarUrl: '/a.png' });
    expect(JSON.stringify(out)).not.toContain('example.org');
  });

  it('shows "Member" for a person with no full name', () => {
    expect(publicOwnerName({ fullName: null })).toBe('Member');
    expect(publicOwnerName({ fullName: '  ' })).toBe('Member');
    expect(publicOwner({ id: 'u2', username: 'quiet@example.org', fullName: null, avatarUrl: null })!.username).toBe('Member');
  });

  it('passes a missing owner through', () => {
    expect(publicOwner(null)).toBeNull();
  });
});
