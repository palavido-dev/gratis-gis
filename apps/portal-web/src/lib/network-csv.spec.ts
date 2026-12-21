// SPDX-License-Identifier: AGPL-3.0-or-later
import { customersCsv } from './network-csv';

const header = { id: 'id', name: 'Name', lon: 'Lon', lat: 'Lat' };
const base = { count: 0, truncated: false, uncounted: 0, sums: {} };

describe('customersCsv', () => {
  it('writes a header and one row a customer', () => {
    const csv = customersCsv({ ...base, count: 1, list: [{ id: 'c1', pipeId: 'p', label: 'Mill St', lon: -80.5, lat: 43.4 }] }, header);
    expect(csv).toBe('id,Name,Lon,Lat\r\nc1,Mill St,-80.5,43.4\r\n');
  });

  it('ends with a note when the list is not everyone', () => {
    const csv = customersCsv({ ...base, count: 9, list: [{ id: 'c1', pipeId: 'p', lon: 1, lat: 2 }], truncated: true }, header, 'Only 1 of 9');
    expect(csv.endsWith('\r\nOnly 1 of 9\r\n')).toBe(true);
  });

  it('quotes commas, quotes and line breaks in a name', () => {
    const csv = customersCsv({ ...base, count: 1, list: [{ id: 'c1', pipeId: 'p', label: 'A "B", C\nD', lon: 1, lat: 2 }] }, header);
    expect(csv).toContain('"A ""B"", C\nD"');
  });

  it('keeps a spreadsheet from running a name that starts like a formula', () => {
    const csv = customersCsv({ ...base, count: 3, list: ['=SUM(A1)', '+1', '@x'].map((label, i) => ({ id: `c${i}`, pipeId: 'p', label, lon: 1, lat: 2 })) }, header);
    expect(csv).toContain("'=SUM(A1)");
    expect(csv).toContain("'+1");
    expect(csv).toContain("'@x");
  });

  it('also guards a name that starts with a tab or a line break', () => {
    const csv = customersCsv({ ...base, count: 2, list: ['\tcmd', '\nx'].map((label, i) => ({ id: `c${i}`, pipeId: 'p', label, lon: 1, lat: 2 })) }, header);
    expect(csv).toContain("\"'\tcmd\"");
    expect(csv).toContain("\"'\nx\"");
  });
});
