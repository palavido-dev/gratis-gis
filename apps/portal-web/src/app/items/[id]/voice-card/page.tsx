// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from 'next/navigation';
import type { DataCollectionData, DataLayerData, Item, MapData, PickListData } from '@gratis-gis/shared-types';
import { boundFormFor } from '@gratis-gis/shared-types';
import { generateFormFromLayer, type FormSchema, type Question } from '@gratis-gis/form-schema';
import { apiFetch } from '@/lib/api';
import { resolveQuestionPickList } from '@/lib/pick-list-choices';
import { buildVoiceCard, type VoiceCard } from '@/lib/voice-card';
import { pickSublayer } from '../field/target-sublayer';
import { VoiceCardView } from './voice-card-view';

interface Props {
  params: Promise<{ id: string }>;
}

/**
 * Printable card for hands-free voice collection (#2470): the questions of each point layer of a collection,
 * in order, with what to say. Anyone who can open the collection can print it. The words come from the same
 * form the phones open, so the card and the phone agree. See lib/voice-card.ts for the rules it follows.
 */
export default async function VoiceCardPage(props: Props) {
  const { id } = await props.params;
  let dcItem: Item<DataCollectionData>;
  try {
    dcItem = await apiFetch<Item<DataCollectionData>>(`/api/items/${id}`);
  } catch (err) {
    if (err instanceof Error && err.message.includes('404')) notFound();
    throw err;
  }
  if (dcItem.type !== 'data_collection') notFound();
  const dc = (dcItem.data ?? { version: 1 }) as DataCollectionData;
  const get = <T,>(path: string) => apiFetch<T>(path).catch(() => null as T | null);

  // The layers crews add to: a form-first collection's targets, or the data layers drawn on its map.
  const refs: Array<{ dataLayerId: string; layerKey?: string; target: boolean; editable: boolean }> = [];
  const push = (r: { dataLayerId: string; layerKey?: string | undefined; target: boolean; editable: boolean }) => {
    const key = `${r.dataLayerId}:${r.layerKey ?? ''}`;
    const earlier = refs.find((x) => `${x.dataLayerId}:${x.layerKey ?? ''}` === key);
    if (earlier) {
      earlier.editable = earlier.editable || r.editable;
      return;
    }
    refs.push({ dataLayerId: r.dataLayerId, ...(r.layerKey ? { layerKey: r.layerKey } : {}), target: r.target, editable: r.editable });
  };
  const followsMarks = !!dc.mapId && (dc as unknown as { layerMarks?: unknown }).layerMarks === 'map';
  if (dc.mapId) {
    const mapItem = await get<Item<MapData>>(`/api/items/${dc.mapId}`);
    for (const ml of mapItem?.data?.layers ?? []) {
      if (ml.source?.kind !== 'data-layer') continue;
      push({
        dataLayerId: ml.source.itemId,
        layerKey: ml.source.layerKey,
        target: false,
        editable: followsMarks ? ml.interactions?.editingEnabled === true : ml.interactions?.editingEnabled !== false,
      });
    }
  } else {
    for (const tg of dc.targets ?? []) push({ dataLayerId: tg.dataLayerId, layerKey: tg.layerKey, target: true, editable: true });
  }

  const layerItems = new Map<string, Item<DataLayerData> | null>();
  await Promise.all(
    [...new Set(refs.map((r) => r.dataLayerId))].map(async (lid) => {
      layerItems.set(lid, await get<Item<DataLayerData>>(`/api/items/${lid}`));
    }),
  );

  type Pending = { title: string; form: FormSchema; formItemId?: string };
  const pending: Pending[] = [];
  for (const ref of refs) {
    const dl = layerItems.get(ref.dataLayerId);
    const data = dl?.data as DataLayerData | undefined;
    if (!dl || !data || data.version !== 3 || !ref.editable) continue;
    const sub = pickSublayer(data.layers, ref.layerKey, ref.target);
    // Hands-free voice drops points, so only point layers have a card.
    if (!sub || sub.geometryType !== 'point' || sub.editingEnabled === false) continue;
    const formItemId = boundFormFor(dc, dl.id, sub.id) ?? undefined;
    const bound = formItemId ? await get<Item<FormSchema>>(`/api/items/${formItemId}`) : null;
    const title = sub.label ?? sub.name ?? dl.title;
    const boundForm = bound && bound.type === 'form' && bound.data ? (bound.data as FormSchema) : null;
    const form =
      boundForm ??
      generateFormFromLayer(
        {
          key: sub.id,
          label: title,
          fields: sub.fields.map((f) => ({
            name: f.name,
            type: f.type,
            ...(f.label !== undefined ? { label: f.label } : {}),
            ...(f.nullable !== undefined ? { nullable: f.nullable } : {}),
            ...(f.domain !== undefined ? { domain: f.domain } : {}),
            ...(f.storage?.withTime === true ? { storage: { withTime: true } } : {}),
          })),
        },
        { dataLayerId: dl.id, formId: sub.id },
      );
    pending.push({ title, form });
  }

  // Lists that questions name instead of carrying their entries.
  const listIds = new Set<string>();
  const walk = (qs: readonly Question[]) => {
    for (const q of qs) {
      const pid = (q as { pickListId?: string }).pickListId;
      if (pid) listIds.add(pid);
      if (q.type === 'group') walk((q as { children: Question[] }).children);
    }
  };
  pending.forEach((p) => walk(p.form.questions));
  const lists: Record<string, PickListData> = {};
  await Promise.all(
    [...listIds].map(async (lid) => {
      const it = await get<Item<PickListData>>(`/api/items/${lid}`);
      if (it?.data) lists[lid] = it.data as PickListData;
    }),
  );
  const resolve = (qs: Question[]): Question[] =>
    qs.map((q) =>
      q.type === 'group'
        ? ({ ...q, children: resolve((q as { children: Question[] }).children) } as Question)
        : resolveQuestionPickList(q, lists),
    );

  const cards: VoiceCard[] = pending.map((p) =>
    buildVoiceCard({ title: p.title, questions: resolve(p.form.questions) }),
  );
  return <VoiceCardView itemId={dcItem.id} collectionTitle={dcItem.title} cards={cards} />;
}
