// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CustomersAffected } from '@/app/items/[id]/network/types';

/** CSV text for the customers in an answer. Quotes and line breaks in a name are kept safe. */
export function customersCsv(customers: CustomersAffected, header: { name: string; lon: string; lat: string; id: string },
  /** A line at the end of the file, when the list is not everyone. */
  note?: string,
): string {
  const cell = (v: string | number) => {
    const text = String(v);
    // A leading = + - @ would be run as a formula by a spreadsheet, so it is made plain text.
    const safe = /^[=+@\t\r\n]/.test(text) || (/^-/.test(text) && Number.isNaN(Number(text))) ? `'${text}` : text;
    return /[",\r\n\t]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const rows = customers.list.map((c) => [c.id, c.label ?? '', c.lon, c.lat].map(cell).join(','));
  return [[header.id, header.name, header.lon, header.lat].map(cell).join(','), ...rows, ...(note ? [cell(note)] : [])].join('\r\n') + '\r\n';
}

