// SPDX-License-Identifier: AGPL-3.0-or-later
import { isPlaceholderEmail } from './placeholder-email.js';
import { isServiceUsername, serviceEmail, serviceUsername } from './service-account.js';

describe('service account names', () => {
  const id = '3f2b8a1e-9c4d-4e6a-8b7f-1a2b3c4d5e6f';
  it('gives a reserved username that people cannot use', () => {
    expect(serviceUsername('Nightly Parcel Refresh!', id)).toBe('svc.nightly-parcel-refresh.3f2b8a');
    expect(isServiceUsername('svc.nightly.3f2b8a')).toBe(true);
    expect(isServiceUsername(' SVC.x')).toBe(true);
    expect(isServiceUsername('svcx')).toBe(false);
    expect(serviceUsername('日本', id)).toBe('svc.account.3f2b8a');
  });
  it('gives an address that cannot receive mail', () => {
    expect(isPlaceholderEmail(serviceEmail(id))).toBe(true);
  });
});
