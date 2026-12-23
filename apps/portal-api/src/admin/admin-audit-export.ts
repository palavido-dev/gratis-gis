// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AdminAuditService, AuditEventOut } from './admin-audit.service.js';

/**
 * Admin audit export: a date range of the org admin audit as CSV or as
 * JSON lines (one object per line, which a SIEM reads without a wrapper).
 * Rows are read in pages and written as they come, so a year of audit
 * never sits in memory. Used by Admin > Audit and by the operator CLI.
 */

export type AuditExportFormat = 'csv' | 'json';

export const AUDIT_EXPORT_COLUMNS = [
  'time',
  'id',
  'actorUserId',
  'action',
  'targetType',
  'targetId',
  'outcome',
  'detail',
] as const;

export interface AuditRange {
  from: Date | null;
  /** Exclusive. */
  to: Date | null;
}

export class AuditRangeError extends Error {}

/**
 * `from` and `to` are ISO dates or times. A date alone (2026-12-01) means
 * the start of that day UTC for `from` and the end of that day for `to`,
 * so `from=2026-12-01&to=2026-12-31` covers all of December.
 */
export function parseAuditRange(fromRaw?: string, toRaw?: string): AuditRange {
  const parse = (raw: string | undefined, endOfDay: boolean): Date | null => {
    const text = raw?.trim();
    if (!text) return null;
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
    const d = new Date(dateOnly ? `${text}T00:00:00.000Z` : text);
    if (!Number.isFinite(d.getTime())) throw new AuditRangeError(`Not a date: ${text.slice(0, 40)}`);
    if (dateOnly && endOfDay) d.setUTCDate(d.getUTCDate() + 1);
    return d;
  };
  const from = parse(fromRaw, false);
  const to = parse(toRaw, true);
  if (from && to && from >= to) throw new AuditRangeError('The start is not before the end.');
  return { from, to };
}

/** A cell that a spreadsheet would run as a formula gets a leading quote. */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function auditCsvHeader(): string {
  return `${AUDIT_EXPORT_COLUMNS.join(',')}\r\n`;
}

export function auditCsvLine(e: AuditEventOut): string {
  return (
    [
      e.at,
      e.id,
      e.actorUserId ?? '',
      e.action,
      e.targetType,
      e.targetId,
      e.outcome,
      JSON.stringify(e.detail),
    ]
      .map((c) => csvCell(c))
      .join(',') + '\r\n'
  );
}

export function auditJsonLine(e: AuditEventOut): string {
  return (
    JSON.stringify({
      time: e.at,
      id: e.id,
      actorUserId: e.actorUserId,
      action: e.action,
      targetType: e.targetType,
      targetId: e.targetId,
      outcome: e.outcome,
      detail: e.detail,
    }) + '\n'
  );
}

/** Text chunks for the whole export, oldest event first. */
export async function* auditExportChunks(
  audit: Pick<AdminAuditService, 'exportPages'>,
  orgId: string,
  range: AuditRange,
  format: AuditExportFormat,
): AsyncGenerator<string> {
  if (format === 'csv') yield auditCsvHeader();
  const line = format === 'csv' ? auditCsvLine : auditJsonLine;
  for await (const page of audit.exportPages(orgId, range)) {
    yield page.map(line).join('');
  }
}

export function auditExportFileName(format: AuditExportFormat, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `admin-audit-${day}.${format === 'csv' ? 'csv' : 'jsonl'}`;
}
