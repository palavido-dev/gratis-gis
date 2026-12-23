// SPDX-License-Identifier: AGPL-3.0-or-later
import { checkFieldPolicy, DEFAULT_FIELD_POLICY, fieldPolicy, readFieldPolicy } from './field-policy.js';

const logger = { log: jest.fn() } as never;

describe('field app policy', () => {
  it('is today\'s behaviour when nothing is set, including the empty strings compose passes', () => {
    expect(fieldPolicy({})).toEqual(DEFAULT_FIELD_POLICY);
    expect(fieldPolicy({ PORTAL_FIELD_VOICE: '', PORTAL_FIELD_TRACK_LOGS: '  ' })).toEqual({ voice: 'on', trackLogs: 'on' });
  });

  it('reads each setting, ignoring case and spaces', () => {
    expect(fieldPolicy({ PORTAL_FIELD_VOICE: ' On_Device ', PORTAL_FIELD_TRACK_LOGS: 'OFF' })).toEqual({
      voice: 'on_device',
      trackLogs: 'off',
    });
    expect(fieldPolicy({ PORTAL_FIELD_VOICE: 'off' }).voice).toBe('off');
  });

  it('refuses a misspelled value with a message that names the setting and the choices', () => {
    const r = readFieldPolicy({ PORTAL_FIELD_VOICE: 'ondevice', PORTAL_FIELD_TRACK_LOGS: 'no' });
    expect(r.ok).toBe(false);
    const error = r.ok ? '' : r.error;
    expect(error).toContain('PORTAL_FIELD_VOICE is "ondevice"');
    expect(error).toContain('on, on_device, off');
    expect(error).toContain('PORTAL_FIELD_TRACK_LOGS is "no"');
  });

  it('stops startup on a bad value and stays quiet for the defaults', () => {
    expect(() => checkFieldPolicy(logger, { PORTAL_FIELD_VOICE: 'maybe' })).toThrow(/PORTAL_FIELD_VOICE is "maybe"/);
    expect(() => checkFieldPolicy(logger, {})).not.toThrow();
  });
});
