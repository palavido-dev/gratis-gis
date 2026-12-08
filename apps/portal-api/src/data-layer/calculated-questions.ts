// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { linkedDataCollection } from './data-collection-link.js';

/**
 * Ids of the questions whose answer the form computes (`calculate`), top
 * level and inside non-repeat groups (a non-repeat group writes its
 * children's answers at the same level as the group, so the ids are the
 * property names). A computed number going into a decimal field with a
 * declared scale is rounded to it (#1263); a typed answer that does not
 * fit is refused.
 */
export function calculatedQuestionIds(formData: unknown): string[] {
  const out: string[] = [];
  const walk = (questions: unknown): void => {
    if (!Array.isArray(questions)) return;
    for (const qRaw of questions) {
      if (!qRaw || typeof qRaw !== 'object') continue;
      const q = qRaw as { type?: unknown; id?: unknown; repeat?: unknown; children?: unknown; calculate?: unknown };
      if (q.type === 'group') {
        if (!q.repeat) walk(q.children);
        continue;
      }
      if (typeof q.id === 'string' && q.calculate !== undefined && q.calculate !== null) out.push(q.id);
    }
  };
  if (formData && typeof formData === 'object') walk((formData as { questions?: unknown }).questions);
  return out;
}

/**
 * The calculated question ids of the form a data collection binds to a
 * layer, for a write that names the collection (`x-data-collection-id`),
 * or an empty list. Phones and the field app write straight to the
 * layer's features endpoints, not through the form submit path, so the
 * server finds the form here. A header that does not resolve to a
 * collection the caller can read is ignored, like everywhere else.
 */
export async function calculatedFieldsFor(
  prisma: Pick<PrismaService, 'item'>,
  items: Pick<ItemsService, 'get'>,
  user: AuthUser,
  dataCollectionId: string | undefined,
  itemId: string,
  layerKey: string,
): Promise<string[]> {
  if (!dataCollectionId) return [];
  try {
    // The collection must be one the caller can read that includes this
    // data layer, so a binding on another layer's key never applies here.
    if (!(await linkedDataCollection(prisma, items, user, dataCollectionId, itemId))) return [];
    const dc = await items.get(user, dataCollectionId);
    if (dc.type !== 'data_collection') return [];
    const bindings = (dc.data as { formBindings?: Record<string, { formItemId?: unknown }> } | null)?.formBindings;
    const formId = bindings?.[layerKey]?.formItemId;
    if (typeof formId !== 'string') return [];
    const form = await prisma.item.findFirst({
      where: { id: formId, type: 'form', deletedAt: null },
      select: { data: true },
    });
    return calculatedQuestionIds(form?.data);
  } catch {
    return [];
  }
}
