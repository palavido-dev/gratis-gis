// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import type {
  MapData,
  MapLayer,
  NumberFormat,
  WhatsHereFieldSetting,
  WhatsHereLayerSetting,
  WhatsHereStat,
} from '@gratis-gis/shared-types';

import { useScreenLayers } from '../map/whats-here/use-screen-layers';
import { MAX_SUM_FIELDS } from '@/lib/whats-here';

const STAT_CHOICES: Array<[WhatsHereStat, string]> = [
  ['total', 'Total'],
  ['average', 'Average'],
  ['min', 'Minimum'],
  ['max', 'Maximum'],
];

/**
 * Builder settings for What's Here (#858): per layer, whether it shows,
 * which number fields are added up when the panel opens, the label and
 * number format of each total, and the default "Detail by" field. The
 * panel, PDF and spreadsheet all read the same settings.
 */
export function WhatsHereTotalsEditor({
  mapId,
  settings,
  allowChangeTotals,
  canEdit,
  onChange,
}: {
  /** The map the bound Map widget shows (its own, else the app's). */
  mapId: string | undefined;
  settings: WhatsHereLayerSetting[];
  allowChangeTotals: boolean;
  canEdit: boolean;
  onChange: (patch: {
    layers?: WhatsHereLayerSetting[] | undefined;
    allowChangeTotals?: boolean | undefined;
  }) => void;
}) {
  const [mapLayers, setMapLayers] = useState<MapLayer[]>([]);
  useEffect(() => {
    if (!mapId) {
      setMapLayers([]);
      return;
    }
    const controller = new AbortController();
    void fetch(`/api/portal/items/${mapId}`, { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((doc: { data?: Partial<MapData> } | null) => {
        setMapLayers(Array.isArray(doc?.data?.layers) ? (doc!.data!.layers as MapLayer[]) : []);
      })
      .catch(() => setMapLayers([]));
    return () => controller.abort();
  }, [mapId]);
  const { layers, loading } = useScreenLayers(mapLayers, true);

  const find = (id: string) => settings.find((s) => s.mapLayerId === id);
  const save = (id: string, patch: Partial<WhatsHereLayerSetting>) => {
    const next = { ...(find(id) ?? { mapLayerId: id }), ...patch } as WhatsHereLayerSetting;
    const clean: WhatsHereLayerSetting = { mapLayerId: id };
    if (next.hidden) clean.hidden = true;
    if (next.fields && next.fields.length > 0) clean.fields = next.fields;
    if (next.detailBy) clean.detailBy = next.detailBy;
    if (next.countPart) clean.countPart = next.countPart;
    const rest = settings.filter((s) => s.mapLayerId !== id);
    const keep = clean.hidden || clean.fields || clean.detailBy || clean.countPart;
    const all = keep ? [...rest, clean] : rest;
    onChange({ layers: all.length > 0 ? all : undefined });
  };
  const setField = (id: string, name: string, patch: Partial<WhatsHereFieldSetting> | null) => {
    const cur = find(id)?.fields ?? [];
    let next: WhatsHereFieldSetting[];
    if (patch === null) next = cur.filter((f) => f.name !== name);
    else if (cur.some((f) => f.name === name)) {
      next = cur.map((f) => (f.name === name ? { ...f, ...patch } : f));
    } else next = [...cur, { name, ...patch }].slice(0, MAX_SUM_FIELDS);
    save(id, { fields: next });
  };
  const setFormat = (
    id: string,
    f: WhatsHereFieldSetting,
    patch: { [K in keyof NumberFormat]?: NumberFormat[K] | undefined },
  ) => {
    const merged = { ...f.format, ...patch } as NumberFormat;
    for (const k of Object.keys(merged) as Array<keyof NumberFormat>) {
      if (merged[k] === undefined || merged[k] === '') delete merged[k];
    }
    const hasAny = Object.keys(merged).length > 0;
    const cur = find(id)?.fields ?? [];
    save(id, {
      fields: cur.map((x) => {
        if (x.name !== f.name) return x;
        const { format: _drop, ...without } = x;
        return hasAny ? { ...without, format: merged } : without;
      }),
    });
  };

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-2">
      <p className="text-xs font-medium text-ink-0">Totals</p>
      <label className="flex items-center gap-2 text-xs text-ink-1">
        <input
          type="checkbox"
          disabled={!canEdit}
          checked={allowChangeTotals}
          onChange={(e) => onChange({ allowChangeTotals: e.target.checked ? undefined : false })}
        />
        Let users change the totals
      </label>
      <p className="text-xs leading-snug text-muted">
        Pick the number fields each layer adds up when the panel opens. The same labels and
        formats show in the panel, the PDF and the spreadsheet.
      </p>
      {!mapId ? (
        <p className="text-xs text-muted">Pick a map for the Map widget to set up its layers.</p>
      ) : loading && layers.length === 0 ? (
        <p className="text-xs text-muted">Reading the map&apos;s layers…</p>
      ) : layers.length === 0 ? (
        <p className="text-xs text-muted">This map has no data layers What&apos;s Here can read.</p>
      ) : (
        layers.map((layer) => {
          const s = find(layer.mapLayerId);
          const fields = s?.fields ?? [];
          return (
            <details key={layer.mapLayerId} className="rounded border border-border px-2 py-1.5">
              <summary className="cursor-pointer select-none text-xs text-ink-0">
                {layer.title}
                {s?.hidden ? ' (hidden)' : fields.length > 0 ? ` (${fields.length})` : ''}
              </summary>
              <div className="mt-1.5 flex flex-col gap-1.5 text-xs text-ink-1">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={!canEdit}
                    checked={!s?.hidden}
                    onChange={(e) => save(layer.mapLayerId, { hidden: !e.target.checked })}
                  />
                  Show this layer
                </label>
                {!s?.hidden ? (
                  <>
                    {layer.geometry === 'polygon' && layer.numberFields.length > 0 ? (
                      <label className="flex flex-col gap-1">
                        Count
                        <select
                          disabled={!canEdit}
                          value={s?.countPart ?? 'whole'}
                          onChange={(e) =>
                            save(layer.mapLayerId, {
                              countPart: e.target.value === 'inside' ? 'inside' : undefined,
                            } as Partial<WhatsHereLayerSetting>)
                          }
                          className="h-8 rounded border border-border bg-surface-1 px-2 text-xs"
                        >
                          <option value="whole">Whole features that touch the area</option>
                          <option value="inside">Only the part inside the area</option>
                        </select>
                      </label>
                    ) : null}
                    {layer.categoryFields.length > 0 ? (
                      <label className="flex flex-col gap-1">
                        Detail by
                        <select
                          disabled={!canEdit}
                          value={s?.detailBy ?? ''}
                          onChange={(e) => save(layer.mapLayerId, { detailBy: e.target.value })}
                          className="h-8 rounded border border-border bg-surface-1 px-2 text-xs"
                        >
                          <option value="">None</option>
                          {layer.categoryFields.map((f) => (
                            <option key={f.name} value={f.name}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    {layer.numberFields.map((nf) => {
                      const f = fields.find((x) => x.name === nf.name);
                      return (
                        <div key={nf.name} className="flex flex-col gap-1">
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              disabled={!canEdit || (!f && fields.length >= MAX_SUM_FIELDS)}
                              checked={!!f}
                              onChange={(e) =>
                                setField(layer.mapLayerId, nf.name, e.target.checked ? {} : null)
                              }
                            />
                            Add up {nf.label}
                          </label>
                          {f ? (
                            <div className="ml-5 grid grid-cols-2 gap-1">
                              <input
                                aria-label={`Label for ${nf.label}`}
                                placeholder={nf.label}
                                disabled={!canEdit}
                                value={f.label ?? ''}
                                maxLength={100}
                                onChange={(e) =>
                                  setField(layer.mapLayerId, nf.name, {
                                    label: e.target.value || (undefined as unknown as string),
                                  })
                                }
                                className="col-span-2 h-7 rounded border border-border bg-surface-1 px-2"
                              />
                              <input
                                aria-label="Before the number"
                                placeholder="Before (R$)"
                                disabled={!canEdit}
                                value={f.format?.prefix ?? ''}
                                maxLength={20}
                                onChange={(e) =>
                                  setFormat(layer.mapLayerId, f, { prefix: e.target.value })
                                }
                                className="h-7 rounded border border-border bg-surface-1 px-2"
                              />
                              <input
                                aria-label="After the number"
                                placeholder="After (m²)"
                                disabled={!canEdit}
                                value={f.format?.suffix ?? ''}
                                maxLength={20}
                                onChange={(e) =>
                                  setFormat(layer.mapLayerId, f, { suffix: e.target.value })
                                }
                                className="h-7 rounded border border-border bg-surface-1 px-2"
                              />
                              {layer.geometry === 'polygon' && s?.countPart === 'inside' ? (
                                <label className="col-span-2 flex items-center gap-1">
                                  <input
                                    type="checkbox"
                                    disabled={!canEdit}
                                    checked={f.amount === true}
                                    onChange={(e) =>
                                      setField(layer.mapLayerId, nf.name, {
                                        amount: e.target.checked ? true : (undefined as unknown as boolean),
                                      })
                                    }
                                  />
                                  An amount spread over each polygon (people, acres, dollars), scaled
                                  to the part inside. Leave off for rates and percentages.
                                </label>
                              ) : null}
                              <div className="col-span-2 flex flex-wrap gap-x-3 gap-y-1">
                                {STAT_CHOICES.map(([stat, name]) => (
                                  <label key={stat} className="flex items-center gap-1">
                                    <input
                                      type="checkbox"
                                      disabled={!canEdit}
                                      checked={(f.stats ?? ['total']).includes(stat)}
                                      onChange={(e) => {
                                        const cur = f.stats ?? ['total'];
                                        const next = STAT_CHOICES.map(([x]) => x).filter((x) =>
                                          x === stat ? e.target.checked : cur.includes(x),
                                        );
                                        // At least one figure always shows.
                                        if (next.length === 0) return;
                                        setField(layer.mapLayerId, nf.name, {
                                          stats: next,
                                          ...(next.includes('average')
                                            ? {}
                                            : { weightBy: undefined as unknown as string }),
                                        });
                                      }}
                                    />
                                    {name}
                                  </label>
                                ))}
                              </div>
                              {(f.stats ?? []).includes('average') ? (
                                <label className="col-span-2 flex flex-col gap-1">
                                  Weight the average by
                                  <select
                                    disabled={!canEdit}
                                    value={f.weightBy ?? ''}
                                    onChange={(e) =>
                                      setField(layer.mapLayerId, nf.name, {
                                        weightBy: (e.target.value || undefined) as string,
                                      })
                                    }
                                    className="h-7 rounded border border-border bg-surface-1 px-2"
                                  >
                                    <option value="">Not weighted</option>
                                    {layer.numberFields
                                      .filter((x) => x.name !== nf.name)
                                      .map((x) => (
                                        <option key={x.name} value={x.name}>
                                          {x.label}
                                        </option>
                                      ))}
                                  </select>
                                </label>
                              ) : null}
                              <input
                                aria-label="Decimal places"
                                placeholder="Decimals"
                                type="number"
                                min={0}
                                max={20}
                                disabled={!canEdit}
                                value={f.format?.decimals ?? ''}
                                onChange={(e) =>
                                  setFormat(layer.mapLayerId, f, {
                                    decimals:
                                      e.target.value === ''
                                        ? undefined
                                        : Math.min(20, Math.max(0, Number(e.target.value))),
                                  })
                                }
                                className="h-7 rounded border border-border bg-surface-1 px-2"
                              />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </>
                ) : null}
              </div>
            </details>
          );
        })
      )}
    </div>
  );
}
