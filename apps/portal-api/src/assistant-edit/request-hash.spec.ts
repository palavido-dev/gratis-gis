// SPDX-License-Identifier: AGPL-3.0-or-later
import { requestHash } from './assistant-edit.service.js';

const base = { itemId: 'i', layerKey: 'l' };

describe('requestHash', () => {
  it('is the same for the same request whatever the key order', () => {
    const a = requestHash({ ...base, operation: { kind: 'calculate_field', field: 'f', expression: '{{n}}' } });
    const b = requestHash({ ...base, operation: { expression: '{{n}}', field: 'f', kind: 'calculate_field' } });
    expect(a).toBe(b);
  });
  it('differs when the expression or the filter differs', () => {
    const op = { kind: 'calculate_field', field: 'f', expression: '{{n}}' };
    expect(requestHash({ ...base, operation: op })).not.toBe(
      requestHash({ ...base, operation: { ...op, expression: '{{n}}*2' } }),
    );
    expect(requestHash({ ...base, operation: op })).not.toBe(
      requestHash({ ...base, operation: { ...op, filter: { a: 1 } } }),
    );
  });
});
