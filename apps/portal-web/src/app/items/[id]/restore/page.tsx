// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from 'next/navigation';
import type { DataLayerData, DataLayerDataV3, Item } from '@gratis-gis/shared-types';
import { apiFetch } from '@/lib/api';
import { RestoreFlow } from './restore-flow';

export const metadata = { title: 'Restore to a time' };

interface Props {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ layer?: string; run?: string }>;
}

/**
 * Restore a layer to an earlier time. Only the layer's owner and an admin
 * reach it, and only while the server switch is on: the probe below answers
 * 404 to everyone else, and the page then answers 404 too, so it does not
 * show up for people who should not see it.
 */
export default async function RestorePage(props: Props) {
  const { id } = await props.params;
  const { layer, run } = await props.searchParams;
  let item: Item;
  try {
    item = await apiFetch<Item>(`/api/items/${id}`);
  } catch (err) {
    if (err instanceof Error && /\b(403|404)\b/.test(err.message)) notFound();
    throw err;
  }
  const data = item.data as DataLayerData | null;
  if (item.type !== 'data_layer' || data?.version !== 3) notFound();
  const layers = (data as unknown as DataLayerDataV3).layers.map((l) => ({
    id: l.id,
    label: l.label || l.id,
    fields: (l.fields ?? []).map((f) => ({ name: f.name, label: f.label || f.name })),
  }));
  const first = layers.find((l) => l.id === layer) ?? layers[0];
  if (!first) notFound();
  let maxRecords: number | undefined;
  let directRecords: number | undefined;
  try {
    const probe = await apiFetch<{
      available: boolean;
      maxRecords?: number;
      directRecords?: number;
    }>(`/api/items/${id}/layers/${encodeURIComponent(first.id)}/restore/available`);
    if (!probe.available) notFound();
    maxRecords = probe.maxRecords;
    directRecords = probe.directRecords;
  } catch (err) {
    if (err instanceof Error && /\b(403|404)\b/.test(err.message)) notFound();
    throw err;
  }
  return (
    <RestoreFlow
      itemId={item.id}
      itemTitle={item.title}
      layers={layers}
      initialLayerId={first.id}
      {...(maxRecords !== undefined ? { maxRecords } : {})}
      {...(directRecords !== undefined ? { directRecords } : {})}
      initialRunId={run && /^[0-9a-f-]{36}$/i.test(run) ? run : null}
    />
  );
}
