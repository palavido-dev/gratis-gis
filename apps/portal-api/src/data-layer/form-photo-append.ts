// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { isKeyOfKind } from '../storage/object-keys.js';
import { linkedDataCollection } from './data-collection-link.js';

/** Most photo questions, and photos per question, one append may carry. */
export const PHOTO_APPEND_MAX_QUESTIONS = 20;
export const PHOTO_APPEND_MAX_PER_QUESTION = 50;
/** Reads and merges tried when another write lands between the read and the write. */
export const PHOTO_APPEND_ATTEMPTS = 3;

export interface PhotoAnswerDescriptor {
  name: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  key: string;
}

/** Question types whose answer is a list of uploaded files, which the phones send after the record. */
const FILE_QUESTION_TYPES: ReadonlySet<unknown> = new Set(['photo', 'signature', 'audio', 'file']);

/**
 * The file questions (photo, signature, audio, file) a set of form schemas ask at the top level of a record,
 * looking through pages and plain groups, whose answers sit at the same level. A repeat group's answers belong to
 * its child records. Such a question is often bound to no layer column: its answer is stored under the question's
 * id, so the layer's fields alone do not name it.
 */
export function formPhotoQuestionNames(schemas: readonly unknown[], opts: { intoRepeats?: boolean } = {}): Set<string> {
  const out = new Set<string>();
  const walk = (questions: unknown): void => {
    if (!Array.isArray(questions)) return;
    for (const q of questions as Array<Record<string, unknown> | null>) {
      if (q === null || typeof q !== 'object') continue;
      if (FILE_QUESTION_TYPES.has(q.type)) {
        if (typeof q.id === 'string') out.add(q.id);
        // A question bound to a layer column stores its answer under that column.
        const column = (q.bindTo as { column?: unknown } | null | undefined)?.column;
        if (typeof column === 'string') out.add(column);
      } else if ((q.type === 'group' || q.type === 'page') && (opts.intoRepeats === true || !q.repeat)) walk(q.children);
    }
  };
  for (const schema of schemas) walk((schema as { questions?: unknown } | null)?.questions);
  return out;
}

/** The most forms read for one layer when no collection names its form. */
const FORMS_READ_MAX = 50;

/**
 * The forms whose file questions this layer may take after the record: the form a data collection binds to the
 * layer (when the request names a collection the caller can read that includes this layer), plus the forms linked
 * to this data layer that target this sublayer (or name none), most recently changed first, so a layer with many
 * forms never depends on which ones come back. Both, because a record may have been filled in under another form
 * on the layer than the one bound now (the owner switched forms while a phone still held photos).
 */
export async function formsForPhotoAppend(
  prisma: Pick<PrismaService, 'item'>,
  items: Pick<ItemsService, 'get'>,
  user: AuthUser,
  dataCollectionId: string | undefined,
  orgId: string,
  itemId: string,
  layerKey: string,
): Promise<unknown[]> {
  const out: unknown[] = [];
  if (dataCollectionId) {
    try {
      const linked = await linkedDataCollection(prisma, items, user, dataCollectionId, itemId);
      if (linked) {
        const bindings = (linked.item.type === 'data_collection' ? linked.item.data : null) as {
          formBindings?: Record<string, { formItemId?: unknown }>;
        } | null;
        const formId = bindings?.formBindings?.[layerKey]?.formItemId;
        if (typeof formId === 'string') {
          const form = await prisma.item.findFirst({ where: { id: formId, orgId, type: 'form', deletedAt: null }, select: { data: true } });
          if (form) out.push(form.data);
        }
      }
    } catch {
      // Not a collection this caller can read: fall back to the layer's own forms.
    }
  }
  const forms = await prisma.item.findMany({
    where: { orgId, type: 'form', deletedAt: null, data: { path: ['linkedLayerId'], equals: itemId } },
    select: { data: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    take: FORMS_READ_MAX,
  });
  for (const f of forms) {
    const d = f.data as { linkedLayerKey?: unknown } | null;
    if (d !== null && (typeof d.linkedLayerKey !== 'string' || d.linkedLayerKey === layerKey)) out.push(d);
  }
  return out;
}

/**
 * The body of "add photos to my own record": for each photo question, the
 * descriptors to append. Anything else (a question name that is not a plain
 * field name, a descriptor that is not an uploaded attachment key) is refused.
 */
export function parsePhotoAppend(
  body: unknown,
  fieldNames: ReadonlySet<string>,
): Map<string, PhotoAnswerDescriptor[]> {
  const answers = (body as { answers?: unknown } | null)?.answers;
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
    throw new BadRequestException('answers must be an object of photo lists.');
  }
  const entries = Object.entries(answers as Record<string, unknown>);
  if (entries.length === 0 || entries.length > PHOTO_APPEND_MAX_QUESTIONS) {
    throw new BadRequestException('Send between 1 and 20 photo questions.');
  }
  const out = new Map<string, PhotoAnswerDescriptor[]>();
  for (const [question, list] of entries) {
    if (question.startsWith('_') || !fieldNames.has(question)) {
      throw new BadRequestException(`"${question}" is not a question on this layer.`);
    }
    if (!Array.isArray(list) || list.length === 0 || list.length > PHOTO_APPEND_MAX_PER_QUESTION) {
      throw new BadRequestException(`"${question}" needs between 1 and ${PHOTO_APPEND_MAX_PER_QUESTION} photos.`);
    }
    out.set(
      question,
      list.map((d) => {
        const o = d as Record<string, unknown> | null;
        if (o === null || typeof o !== 'object' || !isKeyOfKind(o.key, 'feature-attachment')) {
          throw new BadRequestException(`"${question}" holds a photo that was not uploaded for attachments.`);
        }
        return {
          name: typeof o.name === 'string' ? o.name.slice(0, 255) : String(o.key).split('/').pop()!,
          mimeType: typeof o.mimeType === 'string' ? o.mimeType.slice(0, 127) : 'application/octet-stream',
          sizeBytes: typeof o.sizeBytes === 'number' && Number.isFinite(o.sizeBytes) ? o.sizeBytes : 0,
          url: typeof o.url === 'string' ? o.url.slice(0, 2048) : '',
          key: o.key as string,
        };
      }),
    );
  }
  return out;
}

/** The descriptors a photo question already holds: a list, or a list written as JSON text. Null when it holds anything else. */
function existingList(value: unknown): unknown[] | null {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trimStart().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Append only. The answer for each question becomes what the record holds
 * plus the new descriptors whose key is not there yet, so a retry after a lost
 * answer adds nothing twice and nothing already on the record changes. A
 * question whose current value is not a photo list is refused: this route
 * must not become a way to overwrite another kind of answer.
 */
export function appendPhotoAnswers(
  current: Record<string, unknown>,
  added: ReadonlyMap<string, readonly PhotoAnswerDescriptor[]>,
): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const [question, descriptors] of added) {
    const have = existingList(current[question]);
    if (have === null || have.some((d) => d === null || typeof d !== 'object' || !isKeyOfKind((d as { key?: unknown }).key, 'feature-attachment'))) {
      throw new BadRequestException(`"${question}" is not a photo question.`);
    }
    const keys = new Set(have.map((d) => (d as { key: string }).key));
    out[question] = [...have, ...descriptors.filter((d) => !keys.has(d.key))];
  }
  return out;
}
