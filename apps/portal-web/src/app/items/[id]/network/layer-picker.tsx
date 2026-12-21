// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import type { LayerRef } from './types';

export interface DataLayerOption {
  id: string;
  title: string;
}

interface SubLayer {
  id: string;
  label: string;
  geometryType: string | null;
  fields: string[];
  /** The fields that hold numbers, for settings that add a column up. */
  numericFields: string[];
  bbox: [number, number, number, number] | null;
}

interface RawLayer {
  id: string;
  name?: string;
  label?: string;
  geometryType?: string | null;
  fields?: { name: string; type?: string }[];
  bbox?: [number, number, number, number] | null;
}

/** The data layers the signed-in person can read, for the pickers. */
export function useDataLayerOptions(): { options: DataLayerOption[]; error: boolean } {
  const [options, setOptions] = useState<DataLayerOption[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/portal/items?type=data_layer&lite=1');
        if (!res.ok) throw new Error(String(res.status));
        const items = (await res.json()) as { id: string; title: string }[];
        if (!cancelled) setOptions(items.map((i) => ({ id: i.id, title: i.title })));
      } catch {
        if (!cancelled) setError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return { options, error };
}

/** The sublayers of one data layer item (v3), or null until loaded. */
export function useSubLayers(itemId: string | undefined): SubLayer[] | null {
  const [state, setState] = useState<{ itemId: string; layers: SubLayer[] } | null>(null);
  useEffect(() => {
    if (!itemId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${itemId}`);
        if (!res.ok) throw new Error(String(res.status));
        const item = (await res.json()) as { data?: { version?: number; layers?: RawLayer[] } };
        const raw = item.data?.version === 3 && Array.isArray(item.data.layers) ? item.data.layers : [];
        const layers = raw.map((l) => ({
          id: l.id,
          label: l.label || l.name || l.id,
          geometryType: l.geometryType ?? null,
          fields: (l.fields ?? []).map((f) => f.name),
          numericFields: (l.fields ?? []).filter((f) => f.type === 'number').map((f) => f.name),
          bbox: l.bbox ?? null,
        }));
        if (!cancelled) setState({ itemId, layers });
      } catch {
        if (!cancelled) setState({ itemId, layers: [] });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [itemId]);
  if (!itemId || !state || state.itemId !== itemId) return null;
  return state.layers;
}

interface Props {
  label: string;
  value: LayerRef | undefined;
  onChange: (next: LayerRef | undefined) => void;
  options: DataLayerOption[];
  /** Only sublayers drawn with this geometry are offered. */
  geometry: 'line' | 'point';
  optional?: boolean;
  disabled?: boolean;
  /** The field names of the chosen sublayer, for the settings that name a field. */
  onFields?: (fields: string[], numericFields: string[]) => void;
}

export function LayerPicker({ label, value, onChange, options, geometry, optional, disabled, onFields }: Props) {
  const t = useT();
  const subs = useSubLayers(value?.itemId);
  const fits = (subs ?? []).filter((s) => s.geometryType === geometry);

  useEffect(() => {
    if (!value || !subs) return;
    const chosen = fits.find((s) => s.id === value.layerKey);
    if (chosen) {
      onFields?.(chosen.fields, chosen.numericFields);
    } else if (fits[0]) {
      onChange({ itemId: value.itemId, layerKey: fits[0].id });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subs, value?.itemId, value?.layerKey]);

  return (
    <div className="space-y-1">
      <label className="block text-sm font-medium text-ink-1">{label}</label>
      <select
        className="w-full rounded-md border border-border bg-surface px-2 py-1.5 text-sm"
        value={value?.itemId ?? ''}
        disabled={disabled}
        onChange={(e) => {
          const itemId = e.target.value;
          onChange(itemId ? { itemId, layerKey: '' } : undefined);
        }}
      >
        <option value="">{optional ? t('network.setup.none') : t('network.setup.pickLayer')}</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.title}
          </option>
        ))}
      </select>
      {value && subs && fits.length === 0 ? (
        <p className="text-xs text-danger">
          {geometry === 'line' ? t('network.setup.noLineLayer') : t('network.setup.noPointLayer')}
        </p>
      ) : null}
      {fits.length > 1 ? (
        <select
          className="w-full rounded-md border border-border bg-surface px-2 py-1.5 text-sm"
          value={value?.layerKey ?? ''}
          disabled={disabled}
          aria-label={t('network.setup.pickSublayer')}
          onChange={(e) => value && onChange({ itemId: value.itemId, layerKey: e.target.value })}
        >
          {fits.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}
