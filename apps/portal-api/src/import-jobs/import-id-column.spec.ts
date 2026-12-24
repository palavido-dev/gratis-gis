// SPDX-License-Identifier: AGPL-3.0-or-later
import { badIdMessage, globalIdFromValue, idColumnKey, repeatedIdMessage } from './import-id-column.js';

describe('globalIdFromValue', () => {
  it('turns a geodatabase GlobalID into the portal form', () => {
    expect(globalIdFromValue('{6F9619FF-8B86-D011-B42D-00C04FC964FF}')).toBe('6f9619ff-8b86-d011-b42d-00c04fc964ff');
    expect(globalIdFromValue('  6F9619FF-8B86-D011-B42D-00C04FC964FF ')).toBe('6f9619ff-8b86-d011-b42d-00c04fc964ff');
  });

  it('refuses anything that is not an id', () => {
    for (const bad of [null, undefined, '', 'abc', 12, '{6F9619FF-8B86-D011-B42D-00C04FC964F}', '{6F9619FF-8B86-D011-B42D-00C04FC964FG}', '6F9619FF8B86D011B42D00C04FC964FF']) {
      expect(globalIdFromValue(bad)).toBeNull();
    }
  });
});

describe('idColumnKey', () => {
  it('prefers the exact name and falls back to the same name in another case', () => {
    expect(idColumnKey({ GlobalID: 'x', GLOBALID: 'y' }, 'GlobalID')).toBe('GlobalID');
    expect(idColumnKey({ GLOBALID: 'y' }, 'GlobalID')).toBe('GLOBALID');
    expect(idColumnKey({ NAME: 'y' }, 'GlobalID')).toBeUndefined();
  });
});

describe('messages', () => {
  it('name the row and the value', () => {
    expect(badIdMessage('GlobalID', 7, 'oops')).toContain('Row 7');
    expect(badIdMessage('GlobalID', 7, 'oops')).toContain('"oops"');
    expect(badIdMessage('GlobalID', 7, '')).toContain('is empty');
    expect(repeatedIdMessage('GlobalID', ['6f9619ff-8b86-d011-b42d-00c04fc964ff'], true)).toContain('{6F9619FF-8B86-D011-B42D-00C04FC964FF} and others');
  });
});
