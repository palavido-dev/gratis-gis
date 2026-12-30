// SPDX-License-Identifier: AGPL-3.0-or-later
// No 'use client': the item page (a server component) calls this.
import { unresolvedLogic, type FormSchema } from '@gratis-gis/form-schema';
import { apiFetch } from '@/lib/api';

/** A form with imported survey logic that still does nothing. */
export interface LogicWarning {
  formId: string;
  title: string;
  count: number;
}

interface FormLike {
  id: string;
  title: string;
  data?: unknown;
}

function warningFor(item: FormLike): LogicWarning | null {
  const schema = item.data as FormSchema | undefined;
  if (!schema || !Array.isArray(schema.questions)) return null;
  const count = unresolvedLogic(schema).length;
  return count > 0 ? { formId: item.id, title: item.title, count } : null;
}

/** The form ids a data collection fills in. */
export function formIdsOfCollection(data: unknown): string[] {
  const d = (data ?? {}) as { formBindings?: Record<string, { formItemId?: unknown } | undefined>; layerForms?: Record<string, { formItemId?: unknown } | undefined> };
  const ids = new Set<string>();
  for (const group of [d.formBindings, d.layerForms]) {
    for (const b of Object.values(group ?? {})) {
      if (b && typeof b.formItemId === 'string' && b.formItemId) ids.add(b.formItemId);
    }
  }
  return [...ids];
}

/**
 * Forms behind this item that carry imported logic which does nothing yet:
 * the form itself, or the forms a data collection uses. A form that cannot be
 * read is skipped; this only decides whether to warn.
 */
export async function logicWarningsFor(item: { id: string; type: string; title: string; data?: unknown }): Promise<LogicWarning[]> {
  if (item.type === 'form') {
    const w = warningFor(item);
    return w ? [w] : [];
  }
  if (item.type !== 'data_collection') return [];
  const out: LogicWarning[] = [];
  for (const id of formIdsOfCollection(item.data)) {
    try {
      const form = await apiFetch<FormLike>(`/api/items/${id}`);
      const w = warningFor(form);
      if (w) out.push(w);
    } catch {
      /* unreadable form: no warning from it */
    }
  }
  return out;
}
