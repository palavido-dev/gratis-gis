// SPDX-License-Identifier: AGPL-3.0-or-later
import { pickNameField, recordName } from './restore-name.js';

const f = (name: string, type = 'string', label?: string) => ({
  name,
  type,
  ...(label ? { label } : {}),
});

describe('pickNameField', () => {
  it('prefers a field called name, then title, then label', () => {
    expect(pickNameField([f('notes'), f('Title'), f('name')])).toBe('name');
    expect(pickNameField([f('notes'), f('Title'), f('label')])).toBe('Title');
    expect(pickNameField([f('x'), f('LABEL')])).toBe('LABEL');
  });

  it('reads names without case, spaces or underscores, and by the field label too', () => {
    expect(pickNameField([f('site_name')])).toBe('site_name');
    expect(pickNameField([f('f1', 'string', 'Asset ID')])).toBe('f1');
  });

  it('takes any text field ending in name or title as a last resort', () => {
    expect(pickNameField([f('notes'), f('owner_name')])).toBe('owner_name');
  });

  it('gives null when nothing fits, or the only candidate is not text', () => {
    expect(pickNameField([f('condition'), f('notes')])).toBeNull();
    expect(pickNameField([f('name', 'date')])).toBeNull();
    expect(pickNameField([])).toBeNull();
    expect(pickNameField(undefined)).toBeNull();
  });
});

describe('recordName', () => {
  it('trims, keeps one line, shortens, and drops empties', () => {
    expect(recordName('  Pump\n 3 ')).toBe('Pump 3');
    expect(recordName(42)).toBe('42');
    expect(recordName('x'.repeat(80))).toHaveLength(60);
    expect(recordName('   ')).toBeNull();
    expect(recordName(null)).toBeNull();
    expect(recordName({ a: 1 })).toBeNull();
  });
});
