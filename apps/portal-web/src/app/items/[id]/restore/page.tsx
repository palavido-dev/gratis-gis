// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from 'next/navigation';
import type { DataLayerData, DataLayerDataV3, Item } from '@gratis-gis/shared-types';
import { apiFetch } from '@/lib/api';
import { resolveRestoreEntry, type RestoreProbe } from '@/lib/restore-flow';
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
  const runId = run && /^[0-9a-f-]{36}$/i.test(run) ? run : null;
  const entry = await resolveRestoreEntry(
    layers.map((l) => l.id),
    layer,
    runId,
    async (layerId) => {
      try {
        return await apiFetch<RestoreProbe>(
          `/api/items/${id}/layers/${encodeURIComponent(layerId)}/restore/available`,
        );
      } catch (err) {
        if (err instanceof Error && /\b(403|404)\b/.test(err.message)) return null;
        throw err;
      }
    },
    async (layerId, rid) => {
      try {
        await apiFetch(
          `/api/items/${id}/layers/${encodeURIComponent(layerId)}/restore/runs/${encodeURIComponent(rid)}`,
        );
        return true;
      } catch (err) {
        if (err instanceof Error && /\b(403|404)\b/.test(err.message)) return false;
        throw err;
      }
    },
  );
  if (entry.kind === 'notfound') notFound();
  if (entry.kind === 'pick') {
    return (
      <main className="mx-auto max-w-xl p-6">
        <h1 className="text-xl font-semibold">Restore to a time</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {item.title} has more than one layer. Choose the layer to restore.
        </p>
        <ul className="mt-4 space-y-2">
          {layers.map((l) => (
            <li key={l.id}>
              <a
                className="block rounded-md border px-4 py-3 text-sm hover:bg-muted"
                href={`/items/${encodeURIComponent(item.id)}/restore?layer=${encodeURIComponent(l.id)}`}
              >
                {l.label}
              </a>
            </li>
          ))}
        </ul>
      </main>
    );
  }
  const first = layers.find((l) => l.id === entry.id)!;
  const { maxRecords, directRecords } = entry;
  return (
    <RestoreFlow
      itemId={item.id}
      itemTitle={item.title}
      layers={layers}
      initialLayerId={first.id}
      {...(maxRecords !== undefined ? { maxRecords } : {})}
      {...(directRecords !== undefined ? { directRecords } : {})}
      initialRunId={runId}
    />
  );
}
