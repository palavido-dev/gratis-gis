// SPDX-License-Identifier: AGPL-3.0-or-later
// No 'use client': the item page (a server component) calls this.
import { apiFetch } from '@/lib/api';
import { formIdsOfCollection, logicWarningsFrom, type FormLike, type LogicWarning } from './logic-warning-core';

export { formIdsOfCollection, type LogicWarning };

/**
 * Forms behind this item that carry imported logic which does nothing yet:
 * the form itself, or the forms a data collection uses. A form that cannot be
 * read is skipped; this only decides whether to warn.
 */
export async function logicWarningsFor(item: { id: string; type: string; title: string; data?: unknown }): Promise<LogicWarning[]> {
  return logicWarningsFrom([item.id], async (id) => (id === item.id ? item : await apiFetch<FormLike & { type: string }>(`/api/items/${id}`)));
}
