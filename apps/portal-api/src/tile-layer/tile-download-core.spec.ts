// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  extractArgs,
  humanToBytes,
  parseBbox,
  parseDryRun,
  parseMaxZoom,
  parseProgressPercent,
  requiredDiskBytes,
  pathInside,
  safeArchiveName,
  TileDownloadInputError,
} from './tile-download-core.js';

// Output copied from a real `pmtiles extract --dry-run` (go-pmtiles 1.31).
const DRY_RUN = `2026/12/12 18:34:53 extract.go:401: fetching 0 dirs, 0 chunks, 0 requests
2026/12/12 18:34:53 extract.go:441: Region tiles 6, result tile entries 6
2026/12/12 18:34:53 extract.go:450: fetching 6 tiles, 1 chunks, 1 requests
2026/12/12 18:34:53 extract.go:606: Completed in 534.765µs with 4 download threads (11218.64 tiles/s).
2026/12/12 18:34:53 extract.go:611: Extract required 4 total requests.
2026/12/12 18:34:53 extract.go:612: Extract transferred 1.1 kB (overfetch 0.05) for an archive size of 1.1 kB`;

describe('parseBbox', () => {
  it('accepts a normal area', () => {
    expect(parseBbox([-81.7, 38.3, -81.6, 38.4])).toEqual([-81.7, 38.3, -81.6, 38.4]);
  });
  it.each([
    [undefined],
    ['1,2,3,4'],
    [[1, 2, 3]],
    [[1, 2, 3, NaN]],
    [[1, 2, 3, '4']],
    [[-200, 0, 10, 10]],
    [[0, -90, 10, 10]],
    [[10, 0, 5, 10]],
    [[0, 10, 5, 10]],
  ])('refuses %j', (v) => {
    expect(() => parseBbox(v)).toThrow(TileDownloadInputError);
  });
});

describe('parseMaxZoom', () => {
  it('defaults to 14 and bounds the choice', () => {
    expect(parseMaxZoom(undefined)).toBe(14);
    expect(parseMaxZoom(15)).toBe(15);
    expect(() => parseMaxZoom(16)).toThrow(TileDownloadInputError);
    expect(() => parseMaxZoom(0)).toThrow(TileDownloadInputError);
    expect(() => parseMaxZoom(12.5)).toThrow(TileDownloadInputError);
    expect(() => parseMaxZoom('14')).toThrow(TileDownloadInputError);
  });
});

describe('safeArchiveName', () => {
  it('keeps a plain name and adds the extension once', () => {
    expect(safeArchiveName('west-virginia', 'x')).toBe('west-virginia.pmtiles');
    expect(safeArchiveName('West Virginia.PMTILES', 'x')).toBe('west-virginia.pmtiles');
  });
  it('cannot leave the folder', () => {
    expect(safeArchiveName('../../etc/passwd', 'x')).toBe('etc-passwd.pmtiles');
    expect(safeArchiveName('a/b\\c', 'x')).toBe('a-b-c.pmtiles');
    expect(safeArchiveName('..', 'fallback')).toBe('fallback.pmtiles');
    expect(safeArchiveName('a'.repeat(100000) + '-'.repeat(100000), 'x').length).toBeLessThan(100);
    expect(safeArchiveName('.hidden', 'x')).toBe('hidden.pmtiles');
  });
  it('uses the fallback for nothing usable', () => {
    expect(safeArchiveName(undefined, 'streets')).toBe('streets.pmtiles');
    expect(safeArchiveName('   ', 'streets')).toBe('streets.pmtiles');
    expect(safeArchiveName(42, 'streets')).toBe('streets.pmtiles');
  });
});

describe('extractArgs', () => {
  it('builds the command and adds --dry-run only when asked', () => {
    const args = extractArgs('https://example.test/a.pmtiles', '/out/a.part', [-81.7, 38.3, -81.6, 38.4], 14, false);
    expect(args).toEqual([
      'extract',
      'https://example.test/a.pmtiles',
      '/out/a.part',
      '--bbox=-81.7,38.3,-81.6,38.4',
      '--minzoom=0',
      '--maxzoom=14',
    ]);
    expect(extractArgs('s', 'o', [0, 0, 1, 1], 10, true).at(-1)).toBe('--dry-run');
  });
});

describe('parsing the tool output', () => {
  it('converts decimal units', () => {
    expect(humanToBytes('1.1 kB')).toBe(1100);
    expect(humanToBytes('2.5 GB')).toBe(2_500_000_000);
    expect(humanToBytes('12 B')).toBe(12);
    expect(humanToBytes('lots')).toBeNull();
  });
  it('reads a dry run', () => {
    expect(parseDryRun(DRY_RUN)).toEqual({ tiles: 6, bytes: 1100 });
  });
  it('returns null when the tool output changes, never zero', () => {
    expect(parseDryRun('Region tiles 6')).toBeNull();
    expect(parseDryRun('for an archive size of 1 GB')).toBeNull();
    expect(parseDryRun('')).toBeNull();
  });
  it('takes the latest progress percent from a redrawn line', () => {
    expect(parseProgressPercent('fetching chunks   0% |   |\rfetching chunks  42% |###|\r')).toBe(42);
    expect(parseProgressPercent('no progress yet')).toBeNull();
  });
});

describe('requiredDiskBytes', () => {
  it('adds ten percent and a fixed margin', () => {
    expect(requiredDiskBytes(1_000_000_000)).toBe(1_100_000_000 + 256 * 1024 * 1024);
  });
  it('asks for two copies when the import follows', () => {
    expect(requiredDiskBytes(1_000_000_000, true)).toBe(2_200_000_000 + 256 * 1024 * 1024);
  });
});

describe('pathInside', () => {
  it('stays in the folder', () => {
    expect(pathInside('/data/in', 'a.pmtiles')).toBe('/data/in/a.pmtiles');
    expect(() => pathInside('/data/in', '../x')).toThrow(TileDownloadInputError);
    expect(() => pathInside('/data/in', '/etc/passwd')).toThrow(TileDownloadInputError);
    expect(() => pathInside('/data/in', '..')).toThrow(TileDownloadInputError);
  });
});
