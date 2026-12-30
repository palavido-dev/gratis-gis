// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import type { MapLayerSource } from '@gratis-gis/shared-types';
import { loadPanelLayerInfo } from '@/lib/feature-panel-data';

const NONE: Record<string, string> = {};

/**
 * The friendly names (labels) a data layer's schema gives its fields, by field name. Empty until the schema
 * has loaded, and for sources with no schema. Editors show these on field chips and in field lists, with
 * the raw name kept as small secondary text.
 */
export function useFieldLabels(source: MapLayerSource | undefined): Record<string, string> {
  const [labels, setLabels] = useState<Record<string, string>>(NONE);
  const itemId = source?.kind === 'data-layer' ? source.itemId : null;
  const layerKey = source?.kind === 'data-layer' ? source.layerKey : undefined;
  useEffect(() => {
    let live = true;
    if (!itemId) {
      setLabels(NONE);
      return;
    }
    void loadPanelLayerInfo(itemId, layerKey).then((info) => {
      if (!live) return;
      const out: Record<string, string> = {};
      for (const f of info.fields) if (f.label && f.label.trim() && f.label.trim() !== f.name) out[f.name] = f.label.trim();
      setLabels(Object.keys(out).length ? out : NONE);
    });
    return () => {
      live = false;
    };
  }, [itemId, layerKey]);
  return labels;
}
