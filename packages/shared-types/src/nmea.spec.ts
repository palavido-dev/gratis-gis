// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NmeaFixBuilder, parseNmeaLines, parseSentence } from './nmea';

const fixture = (name: string): string[] =>
  readFileSync(join(__dirname, '__fixtures__', 'nmea', name), 'utf8').split(/\r?\n/);

/** Wrap a sentence body with `$` and its checksum. */
function s(body: string): string {
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) sum ^= body.charCodeAt(i);
  return `$${body}*${sum.toString(16).toUpperCase().padStart(2, '0')}`;
}

const NOW = Date.UTC(2026, 10, 23, 18, 0, 0);

describe('parseSentence', () => {
  it('checks the checksum and strips the talker', () => {
    expect(parseSentence(s('GNGGA,1,2'))).toEqual({ type: 'GGA', fields: ['1', '2'] });
    expect(parseSentence('$GNGGA,1,2*00')).toBeNull();
    expect(parseSentence('garbage')).toBeNull();
  });
});

describe('NmeaFixBuilder', () => {
  it('builds an RTK fix with receiver error estimates', () => {
    const b = new NmeaFixBuilder(() => NOW);
    expect(
      b.push(s('GNRMC,175959.00,A,3355.1234,N,11701.5678,W,1.944,90.0,231126,,,R')),
    ).toBeNull();
    expect(b.push(s('GNGSA,A,3,01,02,03,04,05,06,07,08,,,,,1.20,0.70,0.95'))).toBeNull();
    expect(b.push(s('GNGST,175959.00,0.5,0.02,0.01,45.0,0.012,0.016,0.030'))).toBeNull();
    const fix = b.push(
      s('GNGGA,175959.00,3355.1234,N,11701.5678,W,4,18,0.70,450.20,M,-32.10,M,1.0,0042'),
    )!;
    expect(fix.lat).toBeCloseTo(33 + 55.1234 / 60, 8);
    expect(fix.lon).toBeCloseTo(-(117 + 1.5678 / 60), 8);
    expect(fix.fixType).toBe(4);
    expect(fix.satellites).toBe(18);
    expect(fix.altitudeM).toBeCloseTo(418.1, 6);
    expect(fix.pdop).toBe(1.2);
    expect(fix.vdop).toBe(0.95);
    expect(fix.hdop).toBe(0.7);
    expect(fix.correctionAgeS).toBe(1);
    expect(fix.stationId).toBe('0042');
    expect(fix.hRmsM).toBeCloseTo(0.02, 6);
    expect(fix.vRmsM).toBe(0.03);
    expect(fix.accuracyM).toBeCloseTo(0.02, 6);
    expect(fix.accuracyFromReceiver).toBe(true);
    expect(fix.speedMps).toBeCloseTo(1, 3);
    expect(fix.courseDeg).toBe(90);
    expect(fix.fixAt).toBe(Date.UTC(2026, 10, 23, 17, 59, 59));
  });

  it('estimates accuracy from HDOP without GST, and skips a no-fix line', () => {
    const b = new NmeaFixBuilder(() => NOW);
    expect(b.push(s('GPGGA,175959,3355.0,N,11701.0,W,0,0,,,M,,M,,'))).toBeNull();
    const fix = b.push(s('GPGGA,175959,3355.0,S,11701.0,E,1,7,1.5,100.0,M,,M,,'))!;
    expect(fix.lat).toBeLessThan(0);
    expect(fix.lon).toBeGreaterThan(0);
    expect(fix.accuracyFromReceiver).toBe(false);
    expect(fix.accuracyM).toBeCloseTo(6, 6);
    expect(fix.stationId).toBeNull();
  });
});

describe('parseNmeaLines', () => {
  const NOW_WALK = Date.UTC(2026, 11, 3, 10, 16, 0);

  it('reads a walk: one fix per second, a bad checksum rejected, a cut-off line ignored', () => {
    const r = parseNmeaLines(fixture('walk-gps.nmea'), null, NOW_WALK);
    expect(r.fixes).toHaveLength(40);
    expect(r.rejected).toBe(1);
    expect(r.noFix).toBe(0);
    const first = r.fixes[0]!;
    expect(first.fixType).toBe(1);
    expect(first.fixAt).toBe(Date.UTC(2026, 11, 3, 10, 15, 0));
    expect(first.accuracyFromReceiver).toBe(false);
    expect(first.speedMps).toBeCloseTo(1.4, 2);
    expect(first.courseDeg).toBe(40);
    expect(first.pdop).toBe(2);
    const last = r.fixes[r.fixes.length - 1]!;
    expect(last.fixAt - first.fixAt).toBe(39_000);
    expect(last.lat).toBeGreaterThan(first.lat);
    expect(last.lon).toBeGreaterThan(first.lon);
  });

  it('reads RTK with receiver error estimates', () => {
    const r = parseNmeaLines(fixture('rtk-fixed.nmea'), null, NOW_WALK);
    expect(r.fixes.map((f) => f.fixType)).toEqual([5, 5, 5, ...Array(12).fill(4)]);
    for (const f of r.fixes) {
      expect(f.accuracyFromReceiver).toBe(true);
      expect(f.accuracyM).toBeCloseTo(0.02, 6);
      expect(f.stationId).toBe('0042');
      expect(f.correctionAgeS).toBe(1);
    }
  });

  it('counts no-fix GGA lines and recovers', () => {
    const r = parseNmeaLines(fixture('signal-loss.nmea'), null, NOW_WALK);
    expect(r.noFix).toBe(6);
    expect(r.fixes.map((f) => f.fixType)).toEqual([...Array(5).fill(1), ...Array(7).fill(2)]);
    expect(r.fixes[5]?.stationId).toBe('0001');
  });

  it('keeps the right day across UTC midnight', () => {
    const r = parseNmeaLines(fixture('midnight.nmea'), null, Date.UTC(2026, 11, 4, 0, 0, 3));
    expect(r.fixes.map((f) => f.fixAt)).toEqual([
      Date.UTC(2026, 11, 3, 23, 59, 58),
      Date.UTC(2026, 11, 3, 23, 59, 59),
      Date.UTC(2026, 11, 4, 0, 0, 0),
      Date.UTC(2026, 11, 4, 0, 0, 1),
      Date.UTC(2026, 11, 4, 0, 0, 2),
    ]);
  });

  it('gives the same fixes whether the log arrives whole or in pieces', () => {
    const lines = fixture('rtk-fixed.nmea');
    const whole = parseNmeaLines(lines, null, NOW_WALK);
    const pieces: typeof whole.fixes = [];
    let state: ReturnType<typeof parseNmeaLines>['state'] | null = null;
    for (let i = 0; i < lines.length; i += 7) {
      const part = parseNmeaLines(lines.slice(i, i + 7), state, NOW_WALK);
      pieces.push(...part.fixes);
      state = part.state;
    }
    expect(pieces).toEqual(whole.fixes);
  });

  it('survives hostile state', () => {
    const r = parseNmeaLines([], { pdop: 'x' as unknown as number, hRms: Number.NaN }, NOW_WALK);
    expect(r.state.pdop).toBeNull();
    expect(r.state.hRms).toBeNull();
  });
});
