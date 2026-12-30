// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure and client-safe: used by the item page (server) and by every route that shares or collects.
import { unresolvedLogic, type FormSchema } from '@gratis-gis/form-schema';

/** A form with imported survey logic that still does nothing. */
export interface LogicWarning {
  formId: string;
  title: string;
  count: number;
}

export interface FormLike {
  id: string;
  title: string;
  data?: unknown;
}

export function warningFor(item: FormLike): LogicWarning | null {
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
 * Forms behind these items that carry imported logic which does nothing yet:
 * a form itself, or the forms a data collection uses. `read` returns an item
 * or null when it cannot be read; an unreadable item never blocks anything.
 */
export async function logicWarningsFrom(
  ids: readonly string[],
  read: (id: string) => Promise<(FormLike & { type: string }) | null>,
): Promise<LogicWarning[]> {
  const seen = new Set<string>();
  const out: LogicWarning[] = [];
  const addForm = async (id: string): Promise<void> => {
    if (seen.has(id)) return;
    seen.add(id);
    const item = await read(id).catch(() => null);
    const w = item ? warningFor(item) : null;
    if (w) out.push(w);
  };
  await Promise.all(
    ids.map(async (id) => {
      const item = await read(id).catch(() => null);
      if (!item) return;
      if (item.type === 'form') {
        seen.add(id);
        const w = warningFor(item);
        if (w) out.push(w);
      } else if (item.type === 'data_collection') {
        await Promise.all(formIdsOfCollection(item.data).map(addForm));
      }
    }),
  );
  const byForm = new Map(out.map((w) => [w.formId, w]));
  return [...byForm.values()];
}
