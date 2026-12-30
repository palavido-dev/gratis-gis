// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useMemo } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { FEATURE_PANEL_SETUP_VISIBLE, type MapLayerPopup, type MapLayerSource } from '@gratis-gis/shared-types';
import type { LayerMetadata } from './layer-metadata';
import { TemplateInput } from './template-input';
import { PanelSetup } from './panel-setup';
import { useT } from '@/lib/i18n/locale-context';

interface Props {
  value: MapLayerPopup;
  metadata: LayerMetadata;
  /** The layer's source, so the feature panel settings can read the field schema. */
  source?: MapLayerSource | undefined;
  onChange: (next: MapLayerPopup) => void;
}

/**
 * Click-popup editor with three body modes:
 *
 *   - All fields: list every property on the feature (zero config).
 *   - Picked fields: ordered allow-list of fields.
 *   - Template: hand-written Handlebars-lite string with {{field}}
 *     interpolation and optional `| formatter` pipes. A live preview
 *     renders against a real feature pulled from layer metadata.
 *
 * Mixed-mode popups (custom title + picked body, etc.) fall out
 * naturally from the independent title template + body mode knobs.
 */
export function PopupEditor({ value, metadata, source, onChange }: Props) {
  const t = useT();

  function patch(p: Partial<MapLayerPopup>) {
    onChange({ ...value, ...p });
  }

  // The popup-trigger toggles ("Click shows popup", "Popup on
  // hover") live in the Interactions section now (they're behavior
  // toggles; this section is content configuration). When neither
  // trigger is on the section renders an empty-state nudge instead
  // of the title/body editors so a no-op section doesn't sit
  // open with no effect.
  const triggerActive = value.enabled || value.showOnHover === true;
  // The panel layout is offered only once every app can show it; a layer already on it keeps its settings.
  const panelOffered = FEATURE_PANEL_SETUP_VISIBLE || value.mode === 'panel' || value.panel !== undefined;

  return (
    <div className="space-y-3">
      {!triggerActive ? (
        <p className="rounded-md border border-border bg-surface-2 px-3 py-2 text-xs text-muted">
          {t('mapPopupEditor.popupsOffPrefix')}{' '}
          <em>{t('mapLayerPanel.toggles.clickShowsPopup')}</em>{' '}
          {t('mapPopupEditor.popupsOffOr')}{' '}
          <em>{t('mapLayerPanel.toggles.popupOnHover')}</em>{' '}
          {t('mapPopupEditor.popupsOffSuffix')}
        </p>
      ) : (
        <>
          {value.mode === 'panel' ? null : <TitleEditor value={value} metadata={metadata} onPatch={patch} />}

          <div>
            <label className="mb-2 block text-2xs uppercase tracking-wide text-muted">
              {t('mapPopupEditor.body')}
            </label>
            <div className={`grid gap-2 ${panelOffered ? 'grid-cols-2' : 'grid-cols-3'}`}>
              <ModeBtn
                active={value.mode === 'all'}
                onClick={() => patch({ mode: 'all' })}
                label={t('mapPopupEditor.modeAll')}
              />
              <ModeBtn
                active={value.mode === 'picked'}
                onClick={() => patch({ mode: 'picked' })}
                label={t('mapPopupEditor.modePicked')}
              />
              <ModeBtn
                active={value.mode === 'template'}
                onClick={() => patch({ mode: 'template' })}
                label={t('mapPopupEditor.modeTemplate')}
              />
              {panelOffered ? (
                <ModeBtn
                  active={value.mode === 'panel'}
                  onClick={() => patch({ mode: 'panel', panel: value.panel ?? { keyFacts: [], tabs: [] } })}
                  label={t('mapPopupEditor.modePanel')}
                />
              ) : null}
            </div>
          </div>

          {value.mode === 'picked' ? (
            <PickedEditor value={value} metadata={metadata} onPatch={patch} />
          ) : null}
          {value.mode === 'template' ? (
            <TemplateEditor value={value} metadata={metadata} onPatch={patch} />
          ) : null}
          {value.mode === 'panel' && source ? (
            <PanelSetup value={value} metadata={metadata} source={source} onChange={onChange} />
          ) : null}
        </>
      )}
    </div>
  );
}

function TitleEditor({
  value,
  metadata,
  onPatch,
}: {
  value: MapLayerPopup;
  metadata: LayerMetadata;
  onPatch: (p: Partial<MapLayerPopup>) => void;
}) {
  const t = useT();
  const sample = useMemo(
    () => metadata.sampleProperties ?? synthesizeSample(metadata),
    [metadata],
  );
  return (
    <div>
      <label className="mb-1 block text-2xs uppercase tracking-wide text-muted">
        {t('mapPopupEditor.titleTemplate')}
      </label>
      <TemplateInput
        value={value.titleTemplate}
        onChange={(next) => onPatch({ titleTemplate: next })}
        fields={metadata.fields}
        labels={metadata.fieldLabels}
        sampleProperties={sample}
        placeholder={t('fieldChips.placeholderTitle')}
      />
    </div>
  );
}

function PickedEditor({
  value,
  metadata,
  onPatch,
}: {
  value: MapLayerPopup;
  metadata: LayerMetadata;
  onPatch: (p: Partial<MapLayerPopup>) => void;
}) {
  const t = useT();

  function moveField(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= value.fields.length) return;
    const next = [...value.fields];
    const tmp = next[idx]!;
    next[idx] = next[target]!;
    next[target] = tmp;
    onPatch({ fields: next });
  }
  function removeField(idx: number) {
    onPatch({ fields: value.fields.filter((_, i) => i !== idx) });
  }
  function addField(name: string) {
    if (!name || value.fields.includes(name)) return;
    onPatch({ fields: [...value.fields, name] });
  }
  const unpicked = metadata.fields.filter((f) => !value.fields.includes(f));

  return (
    <div className="space-y-2 rounded-md border border-border bg-surface-1 p-2">
      {value.fields.length === 0 ? (
        <p className="text-2xs text-muted">{t('mapPopupEditor.noFieldsYet')}</p>
      ) : (
        <ul className="space-y-1">
          {value.fields.map((f, i) => (
            <li key={f} className="flex items-center gap-1">
              <span className="flex-1 truncate text-xs">{f}</span>
              <button
                type="button"
                onClick={() => moveField(i, -1)}
                disabled={i === 0}
                aria-label={t('mapPopupEditor.moveUpAria')}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 disabled:opacity-30"
              >
                <ArrowUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => moveField(i, 1)}
                disabled={i === value.fields.length - 1}
                aria-label={t('mapPopupEditor.moveDownAria')}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 disabled:opacity-30"
              >
                <ArrowDown className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => removeField(i)}
                aria-label={t('mapPopupEditor.removeFieldAria')}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-danger"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        {metadata.fields.length > 0 ? (
          <select
            value=""
            onChange={(e) => {
              addField(e.target.value);
              e.target.value = '';
            }}
            disabled={unpicked.length === 0}
            className="h-8 min-w-0 flex-1 rounded border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30 disabled:opacity-50"
          >
            <option value="">
              {unpicked.length === 0
                ? t('mapLayerPanel.search.allFieldsAdded')
                : t('mapLayerPanel.search.addField')}
            </option>
            {unpicked.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        ) : (
          <input
            type="text"
            placeholder={t('mapLayerPanel.search.fieldNamePlaceholder')}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                addField((e.target as HTMLInputElement).value.trim());
                (e.target as HTMLInputElement).value = '';
              }
            }}
            className="h-8 min-w-0 flex-1 rounded border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
          />
        )}
        {metadata.loading ? (
          <span className="self-center text-2xs text-muted">
            {t('mapPopupEditor.loading')}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function TemplateEditor({
  value,
  metadata,
  onPatch,
}: {
  value: MapLayerPopup;
  metadata: LayerMetadata;
  onPatch: (p: Partial<MapLayerPopup>) => void;
}) {
  const t = useT();
  // Live preview: render the body against a sample feature, falling
  // back to a synthetic one if the layer hasn't loaded any yet.
  const sample = useMemo(
    () => metadata.sampleProperties ?? synthesizeSample(metadata),
    [metadata],
  );

  return (
    <div className="space-y-2">
      <TemplateInput
        value={value.bodyTemplate}
        onChange={(next) => onPatch({ bodyTemplate: next })}
        fields={metadata.fields}
        sampleProperties={sample}
        placeholder={t('mapPopupEditor.bodyPlaceholder')}
        multiline
        rows={6}
        previewAsHtml
        extraInserts={[
          { label: t('mapPopupEditor.lineBreakInsert'), insert: '<br>' },
        ]}
      />
      <p className="text-2xs text-muted">
        <code className="rounded bg-surface-2 px-1">{`{{field}}`}</code>{' '}
        {t('mapPopupEditor.templateFieldReads')}{' '}
        <code className="rounded bg-surface-2 px-1">
          {t('mapPopupEditor.fieldFmtExample')}
        </code>{' '}
        {t('mapPopupEditor.templateFmtFormats')}
      </p>
    </div>
  );
}

function ModeBtn({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-md border p-2 text-xs font-medium transition-colors ${
        active
          ? 'border-accent bg-accent/5 text-ink-0 ring-2 ring-accent/30'
          : 'border-border bg-surface-1 text-muted hover:bg-surface-2'
      }`}
    >
      {label}
    </button>
  );
}

/**
 * Build a sample feature for the live preview when the canvas hasn't
 * loaded a real one yet.  Each known field gets either the first
 * cached value or a `<field>` placeholder so the template renders
 * readably while the author is typing.
 */
function synthesizeSample(metadata: LayerMetadata): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of metadata.fields) {
    out[f] = metadata.valuesByField[f]?.[0] ?? `<${f}>`;
  }
  return out;
}
