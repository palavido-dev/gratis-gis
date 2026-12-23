// SPDX-License-Identifier: AGPL-3.0-or-later
import { AdminAuditService, type AuditEventOut } from './admin-audit.service';
import {
  AuditRangeError,
  auditCsvLine,
  auditExportChunks,
  auditExportFileName,
  csvCell,
  parseAuditRange,
} from './admin-audit-export';

const ev = (n: number, over: Partial<AuditEventOut> = {}): AuditEventOut => ({
  id: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
  at: new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString(),
  actorUserId: 'u-1',
  action: 'user.role',
  targetType: 'user',
  targetId: `t-${n}`,
  outcome: 'succeeded',
  detail: { role: 'editor' },
  ...over,
});

describe('parseAuditRange', () => {
  it('treats a bare end date as the whole day', () => {
    const r = parseAuditRange('2026-12-01', '2026-12-31');
    expect(r.from?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(r.to?.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
  it('keeps an exact time as given and allows an open range', () => {
    const r = parseAuditRange(undefined, '2026-12-01T10:00:00Z');
    expect(r.from).toBeNull();
    expect(r.to?.toISOString()).toBe('2026-12-01T10:00:00.000Z');
  });
  it('refuses garbage and an inverted range', () => {
    expect(() => parseAuditRange('nope')).toThrow(AuditRangeError);
    expect(() => parseAuditRange('2026-12-05', '2026-12-01')).toThrow(AuditRangeError);
  });
});

describe('csv', () => {
  it('quotes commas, quotes and newlines', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('x\ny')).toBe('"x\ny"');
  });
  it('defuses spreadsheet formulas', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('-1+1')).toBe("'-1+1");
  });
  it('writes a row in column order with the detail as JSON', () => {
    const line = auditCsvLine(ev(1));
    expect(line).toContain('user.role,user,t-1,succeeded,"{""role"":""editor""}"');
    expect(line.endsWith('\r\n')).toBe(true);
  });
});

describe('export', () => {
  it('names the file by day and format', () => {
    const d = new Date('2026-12-23T05:00:00Z');
    expect(auditExportFileName('csv', d)).toBe('admin-audit-2026-12-23.csv');
    expect(auditExportFileName('json', d)).toBe('admin-audit-2026-12-23.jsonl');
  });

  it('streams every page as CSV with one header', async () => {
    const pages = [[ev(1), ev(2)], [ev(3)]];
    const audit = {
      exportPages: async function* () {
        for (const p of pages) yield p;
      },
    };
    let text = '';
    for await (const c of auditExportChunks(audit, 'org', { from: null, to: null }, 'csv')) text += c;
    const lines = text.trim().split('\r\n');
    expect(lines[0]).toBe('time,id,actorUserId,action,targetType,targetId,outcome,detail');
    expect(lines).toHaveLength(4);
  });

  it('writes JSON lines that each parse on their own', async () => {
    const audit = { exportPages: async function* () { yield [ev(1), ev(2)]; } };
    let text = '';
    for await (const c of auditExportChunks(audit, 'org', { from: null, to: null }, 'json')) text += c;
    const rows = text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ action: 'user.role', targetId: 't-1', detail: { role: 'editor' } });
  });
});

describe('AdminAuditService.exportPages', () => {
  function rowsFor(n: number) {
    return Array.from({ length: n }, (_, i) => ({
      id: `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
      at: new Date(Date.UTC(2026, 11, 1, 0, 0, i)),
      actorUserId: null,
      action: 'user.role',
      targetType: 'user',
      targetId: 'x',
      outcome: 'succeeded',
      detail: {},
    }));
  }

  it('walks pages oldest first, scoped to the org and range, and stops when short', async () => {
    const all = rowsFor(5);
    let calls = 0;
    const findMany = jest.fn(
      async (_args: { where: { orgId: string; AND?: unknown[] }; take: number }) => {
        calls += 1;
        return calls === 1 ? all.slice(0, 2) : calls === 2 ? all.slice(2, 4) : all.slice(4);
      },
    );
    const svc = new AdminAuditService({
      adminAuditEvent: { findMany, deleteMany: jest.fn(async () => ({ count: 0 })) },
    } as never);
    const from = new Date('2026-12-01T00:00:00Z');
    const got: number[] = [];
    for await (const page of svc.exportPages('org-1', { from, to: null }, 2)) got.push(page.length);
    expect(got).toEqual([2, 2, 1]);
    const first = findMany.mock.calls[0]![0];
    expect(first.where.orgId).toBe('org-1');
    expect(first.where.AND).toEqual([{ at: { gte: from } }]);
    // second call continues after the last row of the first page
    expect(JSON.stringify(findMany.mock.calls[1]![0].where.AND)).toContain(all[1]!.id);
  });
});
