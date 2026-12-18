// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { Plus, Trash2, TouchpadIcon } from 'lucide-react';
import type {
  DataCollectionData,
  DataLayerData,
  FeatureField,
  Item,
  TapButton,
  TapValue,
} from '@gratis-gis/shared-types';
import {
  GPS_ACCURACY_FIELD,
  GPS_BELOW_REQUIREMENT_FIELD,
  TAP_MAX_BUTTONS,
  TAP_MAX_LABEL,
  collectionTapButtons,
  isServerStampedField,
  tapBoardProblems,
} from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import { collectionLayerIds } from './gps-accuracy-panel';
import { patchCollectionData } from './patch-collection-data';

/** A point layer a button can add to, with the fields a button may preset. */
interface TapLayer {
  key: string; // dataLayerId + '|' + layerKey
  dataLayerId: string;
  layerKey: string;
  title: string;
  fields: FeatureField[];
}

/** Fields a person would preset: not the portal's own stamped or GPS columns. */
function presetFields(fields: FeatureField[]): FeatureField[] {
  return fields.filter(
    (f) =>
      !isServerStampedField(f.name) &&
      f.name !== GPS_ACCURACY_FIELD &&
      f.name !== GPS_BELOW_REQUIREMENT_FIELD &&
      (f.type === 'string' || f.type === 'number' || f.type === 'boolean') &&
      f.domain?.type !== 'coded-value-ref',
  );
}

async function loadTapLayers(data: DataCollectionData): Promise<TapLayer[]> {
  const ids = await collectionLayerIds(data);
  const out: TapLayer[] = [];
  for (const id of ids) {
    const res = await fetch(`/api/portal/items/${id}`);
    if (!res.ok) continue;
    const item = (await res.json()) as Item<DataLayerData>;
    const d = item.data as DataLayerData | undefined;
    if (!d || d.version !== 3) continue;
    for (const l of d.layers) {
      if (l.geometryType !== 'point') continue;
      out.push({
        key: `${id}|${l.id}`,
        dataLayerId: id,
        layerKey: l.id,
        title: d.layers.length > 1 ? `${item.title}: ${l.label}` : item.title,
        fields: l.fields,
      });
    }
  }
  return out;
}

function newId(): string {
  return `tap-${Math.random().toString(36).slice(2, 10)}`;
}

function coerce(f: FeatureField, raw: string): TapValue | undefined {
  if (raw === '') return undefined;
  if (f.type === 'boolean') return raw === 'true';
  if (f.type === 'number') {
    const n = Number(raw.replace(',', '.'));
    return Number.isFinite(n) ? n : undefined;
  }
  return raw;
}

/**
 * The tap buttons of this collection (`tapButtons`): the board shown in
 * Tap mode in the field apps. One tap there drops a point at the GPS fix
 * with the button's preset values and no form.
 */
export function TapButtonsPanel({
  itemId,
  data,
  canEdit,
}: {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
}) {
  const t = useT();
  const [buttons, setButtons] = useState<TapButton[]>(() => collectionTapButtons(data));
  const [defaultView, setDefaultView] = useState(data.tapButtons?.defaultView === true);
  const [layers, setLayers] = useState<TapLayer[] | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    void loadTapLayers(data).then((l) => {
      if (live) setLayers(l);
    });
    return () => {
      live = false;
    };
  }, [data]);

  const layerOf = (b: TapButton) =>
    layers?.find((l) => l.dataLayerId === b.dataLayerId && (l.layerKey ?? '') === (b.layerKey ?? ''));

  const update = (i: number, patch: Partial<TapButton>) =>
    setButtons((bs) => bs.map((b, j) => (j === i ? { ...b, ...patch } : b)));

  function add() {
    const first = layers?.[0];
    if (!first) return;
    setButtons((bs) => [
      ...bs,
      {
        id: newId(),
        label: '',
        dataLayerId: first.dataLayerId,
        layerKey: first.layerKey,
        values: {},
      },
    ]);
  }

  const problems = tapBoardProblems({ buttons, defaultView });
  const labelCount = new Map<string, number>();
  for (const b of buttons) {
    const k = b.label.trim().toLowerCase();
    labelCount.set(k, (labelCount.get(k) ?? 0) + 1);
  }

  async function save() {
    if (problems.length > 0) return;
    setSaving(true);
    try {
      const res = await patchCollectionData(itemId, {
        tapButtons: buttons.length === 0 ? undefined : { buttons: buttons.map((b) => ({ ...b, label: b.label.trim() })), defaultView },
      });
      if (!res.ok) {
        toast.error(t('tapButtons.saveFailed', { status: res.status }));
        return;
      }
      toast.success(t('tapButtons.saved'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <TouchpadIcon className="h-3.5 w-3.5" />
        {t('tapButtons.title')}
      </h3>
      <p className="mb-3 text-xs text-muted">{t('tapButtons.intro')}</p>

      {layers !== null && layers.length === 0 ? (
        <p className="text-xs text-muted">{t('tapButtons.noPointLayers')}</p>
      ) : null}

      <ul className="space-y-3">
        {buttons.map((b, i) => {
          const layer = layerOf(b);
          const fields = layer ? presetFields(layer.fields) : [];
          const dupe = (labelCount.get(b.label.trim().toLowerCase()) ?? 0) > 1 && b.label.trim() !== '';
          return (
            <li key={b.id} className="rounded-md border border-border bg-surface-0 p-3">
              <div className="flex flex-wrap items-end gap-3">
                <label className="text-xs text-muted">
                  {t('tapButtons.label')}
                  <input
                    type="text"
                    value={b.label}
                    maxLength={TAP_MAX_LABEL}
                    disabled={!canEdit || saving}
                    onChange={(e) => update(i, { label: e.target.value })}
                    aria-invalid={dupe}
                    className="mt-1 block h-9 w-44 rounded-md border border-border bg-surface-1 px-2 text-sm text-ink-1"
                  />
                </label>
                <label className="text-xs text-muted">
                  {t('tapButtons.layer')}
                  <select
                    value={layer?.key ?? ''}
                    disabled={!canEdit || saving}
                    onChange={(e) => {
                      const l = layers?.find((x) => x.key === e.target.value);
                      if (l) update(i, { dataLayerId: l.dataLayerId, layerKey: l.layerKey, values: {} });
                    }}
                    className="mt-1 block h-9 rounded-md border border-border bg-surface-1 px-2 text-sm text-ink-1"
                  >
                    {layer ? null : <option value="">{b.dataLayerId}</option>}
                    {(layers ?? []).map((l) => (
                      <option key={l.key} value={l.key}>
                        {l.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-xs text-muted">
                  {t('tapButtons.color')}
                  <input
                    type="color"
                    value={b.color ?? '#1a73e8'}
                    disabled={!canEdit || saving}
                    onChange={(e) => update(i, { color: e.target.value })}
                    className="mt-1 block h-9 w-12 rounded-md border border-border bg-surface-1"
                  />
                </label>
                <label className="text-xs text-muted">
                  {t('tapButtons.size')}
                  <select
                    value={b.size ?? 'normal'}
                    disabled={!canEdit || saving}
                    onChange={(e) => update(i, { size: e.target.value as 'normal' | 'large' })}
                    className="mt-1 block h-9 rounded-md border border-border bg-surface-1 px-2 text-sm text-ink-1"
                  >
                    <option value="normal">{t('tapButtons.sizeNormal')}</option>
                    <option value="large">{t('tapButtons.sizeLarge')}</option>
                  </select>
                </label>
                {canEdit ? (
                  <button
                    type="button"
                    aria-label={t('tapButtons.remove')}
                    disabled={saving}
                    onClick={() => setButtons((bs) => bs.filter((_, j) => j !== i))}
                    className="h-9 rounded-md border border-border px-2 text-muted hover:text-danger"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                ) : null}
              </div>
              {dupe ? (
                <p role="alert" className="mt-2 text-xs text-danger">
                  {t('tapButtons.duplicateLabel')}
                </p>
              ) : null}
              {fields.length > 0 ? (
                <div className="mt-3">
                  <p className="mb-1 text-xs text-muted">{t('tapButtons.presets')}</p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {fields.map((f) => {
                      const cur = b.values[f.name];
                      const setVal = (raw: string) => {
                        const v = coerce(f, raw);
                        const next = { ...b.values };
                        if (v === undefined) delete next[f.name];
                        else next[f.name] = v;
                        update(i, { values: next });
                      };
                      const common = {
                        disabled: !canEdit || saving,
                        className: 'h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-sm text-ink-1',
                      };
                      return (
                        <label key={f.name} className="text-xs text-muted">
                          {f.label || f.name}
                          {f.domain?.type === 'coded-value' ? (
                            <select {...common} value={cur === undefined || cur === null ? '' : String(cur)} onChange={(e) => {
                              const hit = f.domain?.type === 'coded-value' ? f.domain.values.find((v) => String(v.code) === e.target.value) : undefined;
                              const next = { ...b.values };
                              if (!hit) delete next[f.name];
                              else next[f.name] = hit.code;
                              update(i, { values: next });
                            }}>
                              <option value="">{t('tapButtons.leaveEmpty')}</option>
                              {f.domain.values.map((v) => (
                                <option key={String(v.code)} value={String(v.code)}>
                                  {v.label}
                                </option>
                              ))}
                            </select>
                          ) : f.type === 'boolean' ? (
                            <select {...common} value={cur === undefined || cur === null ? '' : String(cur)} onChange={(e) => setVal(e.target.value)}>
                              <option value="">{t('tapButtons.leaveEmpty')}</option>
                              <option value="true">{t('tapButtons.yes')}</option>
                              <option value="false">{t('tapButtons.no')}</option>
                            </select>
                          ) : (
                            <input
                              {...common}
                              type={f.type === 'number' ? 'number' : 'text'}
                              step="any"
                              value={cur === undefined || cur === null ? '' : String(cur)}
                              onChange={(e) => setVal(e.target.value)}
                              placeholder={t('tapButtons.leaveEmpty')}
                            />
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        {canEdit ? (
          <button
            type="button"
            disabled={saving || !layers || layers.length === 0 || buttons.length >= TAP_MAX_BUTTONS}
            onClick={add}
            className="inline-flex h-9 items-center gap-1 rounded-md border border-border px-3 text-sm hover:bg-surface-2 disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            {t('tapButtons.add')}
          </button>
        ) : null}
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={defaultView}
            disabled={!canEdit || saving}
            onChange={(e) => setDefaultView(e.target.checked)}
          />
          {t('tapButtons.defaultView')}
        </label>
        {canEdit ? (
          <button
            type="button"
            disabled={saving || problems.length > 0}
            onClick={() => void save()}
            className="h-9 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
          >
            {t('tapButtons.save')}
          </button>
        ) : null}
      </div>
    </section>
  );
}
