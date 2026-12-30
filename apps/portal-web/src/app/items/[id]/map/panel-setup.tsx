// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Owner settings for the feature panel layout of a layer's popup: title and subtitle, which photo fills
 * the header, up to three key facts, up to four tabs, where the data came from, and a live preview built
 * with the same function the apps draw from. Fields are always picked, never typed: the title and subtitle
 * are chips, and every other field comes from a list.
 *
 * Nothing here is saved on its own; every change goes up through `onChange`.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  PANEL_MAX_KEY_FACTS,
  PANEL_MAX_TABS,
  buildPanelModel,
  suggestPanel,
  type FeatureField,
  type MapLayerPopup,
  type MapLayerSource,
  type PanelHeaderPhoto,
  type PanelKeyFact,
  type PanelSource,
  type PanelTab,
  type PopupPanelConfig,
} from '@gratis-gis/shared-types';
import { FieldChipInput } from '@/components/field-chip-input';
import { loadPanelLayerInfo } from '@/lib/feature-panel-data';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import type { LayerMetadata } from './layer-metadata';

interface Props {
  value: MapLayerPopup;
  metadata: LayerMetadata;
  /** The layer's source, to read the field schema (labels, types) of a data layer. */
  source: MapLayerSource;
  onChange: (next: MapLayerPopup) => void;
}

type PickField = Pick<FeatureField, 'name' | 'type' | 'label' | 'domain' | 'display'>;

const inputCls =
  'h-8 w-full rounded border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30';
const selectCls = inputCls;
const smallBtn =
  'h-7 rounded border border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50';

export function PanelSetup({ value, metadata, source, onChange }: Props) {
  const t = useT();
  const locale = useLocale();
  const [schema, setSchema] = useState<FeatureField[] | null>(null);
  const [before, setBefore] = useState<MapLayerPopup | null>(null);
  const panel: PopupPanelConfig = value.panel ?? { keyFacts: [], tabs: [] };

  useEffect(() => {
    let live = true;
    if (source.kind === 'data-layer') {
      void loadPanelLayerInfo(source.itemId, source.layerKey).then((info) => live && setSchema(info.fields));
    }
    return () => {
      live = false;
    };
  }, [source]);

  /** Every field the owner can pick, with a friendly label when the schema has one. */
  const fields: PickField[] = useMemo(() => {
    if (schema && schema.length > 0) return schema.filter((f) => !f.name.startsWith('_'));
    return metadata.fields
      .filter((n) => !n.startsWith('_'))
      .map((name) => ({ name, label: name, type: 'string' as const }));
  }, [schema, metadata.fields]);
  const names = useMemo(() => fields.map((f) => f.name), [fields]);
  const labelOf = (name: string): string => {
    const f = fields.find((x) => x.name === name);
    return f && f.label && f.label !== name ? `${f.label} (${name})` : name;
  };

  const setPanel = (p: Partial<PopupPanelConfig>) => onChange({ ...value, mode: 'panel', panel: { ...panel, ...p } });

  /* ---- key facts ---- */
  const facts = panel.keyFacts;
  const setFact = (i: number, patch: Partial<PanelKeyFact>) =>
    setPanel({ keyFacts: facts.map((k, j) => (j === i ? { ...k, ...patch } : k)) });
  const clearable = (k: PanelKeyFact, key: 'label' | 'prefix' | 'suffix', v: string): PanelKeyFact => {
    const { [key]: _drop, ...rest } = k;
    void _drop;
    return v === '' ? rest : { ...rest, [key]: v };
  };

  /* ---- tabs ---- */
  const tabs = panel.tabs;
  const setTab = (i: number, patch: Partial<PanelTab>) => setPanel({ tabs: tabs.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const addTab = () => {
    let n = tabs.length + 1;
    while (tabs.some((x) => x.id === `tab${n}`)) n++;
    setPanel({ tabs: [...tabs, { id: `tab${n}`, label: '', fields: [] }] });
  };

  /* ---- source ---- */
  const src = panel.source;
  const srcMode: 'import' | PanelSource['mode'] = src ? src.mode : 'import';
  const setSource = (mode: 'import' | PanelSource['mode']) => {
    const { source: _old, ...rest } = panel;
    void _old;
    onChange({ ...value, mode: 'panel', panel: mode === 'import' ? rest : { ...rest, source: { mode } } });
  };
  const patchSource = (p: Partial<PanelSource>) => src && setPanel({ source: { ...src, ...p } });
  const dateFields = fields.filter((f) => f.type === 'date' || f.type === 'string');

  /* ---- preview ---- */
  const sample = metadata.sampleProperties;
  const preview = useMemo(() => {
    if (!sample) return null;
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (!zone) return null;
      return buildPanelModel({
        popup: value,
        fields: fields.map((f) => ({ ...f, nullable: true })) as FeatureField[],
        props: sample,
        layerTitle: t('panelSetup.layerTitle'),
        imported: null,
        locale,
        timeZone: zone,
      });
    } catch {
      return null;
    }
  }, [value, fields, sample, locale, t]);

  function suggest() {
    setBefore(value);
    const s = suggestPanel(fields);
    onChange({ ...value, mode: 'panel', titleTemplate: s.titleTemplate, panel: s.panel });
  }

  return (
    <div className="space-y-4" data-testid="panel-setup">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={suggest} disabled={fields.length === 0} className={smallBtn}>
          {t('panelSetup.suggest')}
        </button>
        {before ? (
          <button
            type="button"
            onClick={() => {
              onChange(before);
              setBefore(null);
            }}
            className={smallBtn}
          >
            {t('panelSetup.undoSuggest')}
          </button>
        ) : null}
        <p className="text-2xs text-muted">{t('panelSetup.suggestHint')}</p>
      </div>

      <section className="space-y-2">
        <Heading>{t('panelSetup.titleHeading')}</Heading>
        <FieldChipInput
          ariaLabel={t('panelSetup.titleHeading')}
          value={value.titleTemplate}
          onChange={(titleTemplate) => onChange({ ...value, mode: 'panel', titleTemplate })}
          fields={names}
          formats={false}
          placeholder={t('panelSetup.titlePlaceholder')}
        />
        <Heading>{t('panelSetup.subtitleHeading')}</Heading>
        <FieldChipInput
          ariaLabel={t('panelSetup.subtitleHeading')}
          value={panel.subtitleTemplate ?? ''}
          onChange={(v) => {
            const { subtitleTemplate: _s, ...rest } = panel;
            void _s;
            onChange({ ...value, mode: 'panel', panel: v === '' ? rest : { ...rest, subtitleTemplate: v } });
          }}
          fields={names}
          formats={false}
          placeholder={t('fieldChips.placeholder')}
        />
      </section>

      <section>
        <Heading>{t('panelSetup.photoHeading')}</Heading>
        <div role="radiogroup" aria-label={t('panelSetup.photoHeading')} className="space-y-1">
          {(['first', 'newest', 'none'] as PanelHeaderPhoto[]).map((p) => (
            <label key={p} className="flex cursor-pointer items-start gap-2 text-xs">
              <input
                type="radio"
                name="panel-photo"
                checked={(panel.headerPhoto ?? 'first') === p}
                onChange={() => setPanel({ headerPhoto: p })}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium text-ink-1">{t(`panelSetup.photo.${p}`)}</span>
                <span className="block text-2xs text-muted">{t(`panelSetup.photo.${p}Hint`)}</span>
              </span>
            </label>
          ))}
        </div>
      </section>

      <section className="space-y-2">
        <Heading>{t('panelSetup.factsHeading', { n: PANEL_MAX_KEY_FACTS })}</Heading>
        {facts.map((k, i) => (
          <div key={i} className="space-y-1 rounded-md border border-border p-2">
            <div className="flex gap-1.5">
              <select
                aria-label={t('panelSetup.factField', { n: i + 1 })}
                value={k.field}
                onChange={(e) => setFact(i, { field: e.target.value })}
                className={selectCls}
              >
                {names.includes(k.field) ? null : <option value={k.field}>{k.field}</option>}
                {fields.map((f) => (
                  <option key={f.name} value={f.name}>
                    {labelOf(f.name)}
                  </option>
                ))}
              </select>
              <MoveBtns i={i} n={facts.length} onMove={(to) => setPanel({ keyFacts: move(facts, i, to) })} />
              <button type="button" onClick={() => setPanel({ keyFacts: facts.filter((_, j) => j !== i) })} className={smallBtn}>
                {t('panelSetup.remove')}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <Labeled text={t('panelSetup.factLabel')}>
                <input
                  value={k.label ?? ''}
                  onChange={(e) => setPanel({ keyFacts: facts.map((x, j) => (j === i ? clearable(x, 'label', e.target.value) : x)) })}
                  className={inputCls}
                />
              </Labeled>
              <Labeled text={t('panelSetup.factDecimals')}>
                <input
                  inputMode="numeric"
                  value={k.decimals ?? ''}
                  onChange={(e) => {
                    const n = e.target.value.trim();
                    if (n === '') {
                      const { decimals: _d, ...rest } = k;
                      void _d;
                      setPanel({ keyFacts: facts.map((x, j) => (j === i ? rest : x)) });
                    } else if (/^\d{1,2}$/.test(n) && Number(n) <= 20) setFact(i, { decimals: Number(n) });
                  }}
                  className={inputCls}
                />
              </Labeled>
              <Labeled text={t('panelSetup.factPrefix')}>
                <input
                  value={k.prefix ?? ''}
                  maxLength={20}
                  onChange={(e) => setPanel({ keyFacts: facts.map((x, j) => (j === i ? clearable(x, 'prefix', e.target.value) : x)) })}
                  className={inputCls}
                />
              </Labeled>
              <Labeled text={t('panelSetup.factSuffix')}>
                <input
                  value={k.suffix ?? ''}
                  maxLength={20}
                  onChange={(e) => setPanel({ keyFacts: facts.map((x, j) => (j === i ? clearable(x, 'suffix', e.target.value) : x)) })}
                  className={inputCls}
                />
              </Labeled>
            </div>
            <div className="flex gap-3 text-2xs text-ink-1">
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={k.grouping === true} onChange={(e) => setFact(i, { grouping: e.target.checked })} />
                {t('panelSetup.factGrouping')}
              </label>
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={k.compact === true} onChange={(e) => setFact(i, { compact: e.target.checked })} />
                {t('panelSetup.factCompact')}
              </label>
            </div>
          </div>
        ))}
        <button
          type="button"
          disabled={facts.length >= PANEL_MAX_KEY_FACTS || names.length === 0}
          onClick={() => setPanel({ keyFacts: [...facts, { field: names.find((n) => !facts.some((k) => k.field === n)) ?? names[0]! }] })}
          className={smallBtn}
        >
          {t('panelSetup.addFact')}
        </button>
      </section>

      <section className="space-y-2">
        <Heading>{t('panelSetup.tabsHeading', { n: PANEL_MAX_TABS })}</Heading>
        <p className="text-2xs text-muted">{tabs.length === 0 ? t('panelSetup.tabsAuto') : t('panelSetup.tabsHint')}</p>
        {tabs.map((tab, i) => (
          <div key={tab.id} className="space-y-1.5 rounded-md border border-border p-2">
            <div className="flex gap-1.5">
              <input
                aria-label={t('panelSetup.tabName')}
                placeholder={t('panelSetup.tabName')}
                value={tab.label}
                maxLength={80}
                onChange={(e) => setTab(i, { label: e.target.value })}
                className={inputCls}
              />
              <MoveBtns i={i} n={tabs.length} onMove={(to) => setPanel({ tabs: move(tabs, i, to) })} />
              <button type="button" onClick={() => setPanel({ tabs: tabs.filter((_, j) => j !== i) })} className={smallBtn}>
                {t('panelSetup.remove')}
              </button>
            </div>
            <ul className="flex flex-wrap gap-1">
              {tab.fields.map((f) => (
                <li key={f} className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-2 px-1.5 py-0.5 text-2xs">
                  {labelOf(f)}
                  <button
                    type="button"
                    aria-label={t('fieldChips.removeField', { name: f })}
                    onClick={() => setTab(i, { fields: tab.fields.filter((x) => x !== f) })}
                    className="text-muted hover:text-danger"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
            <select
              aria-label={t('panelSetup.tabAddField')}
              value=""
              onChange={(e) => e.target.value && setTab(i, { fields: [...tab.fields, e.target.value] })}
              className={selectCls}
            >
              <option value="">{t('panelSetup.tabAddField')}</option>
              {fields
                .filter((f) => !tab.fields.includes(f.name))
                .map((f) => (
                  <option key={f.name} value={f.name}>
                    {labelOf(f.name)}
                  </option>
                ))}
            </select>
          </div>
        ))}
        <button type="button" disabled={tabs.length >= PANEL_MAX_TABS} onClick={addTab} className={smallBtn}>
          {t('panelSetup.addTab')}
        </button>
      </section>

      <section className="space-y-1.5">
        <Heading>{t('panelSetup.sourceHeading')}</Heading>
        <div role="radiogroup" aria-label={t('panelSetup.sourceHeading')} className="space-y-1">
          {(['import', 'typed', 'fields', 'none'] as const).map((m) => (
            <label key={m} className="flex cursor-pointer items-center gap-2 text-xs">
              <input type="radio" name="panel-source" checked={srcMode === m} onChange={() => setSource(m)} />
              {t(`panelSetup.source.${m}`)}
            </label>
          ))}
        </div>
        {src?.mode === 'typed' ? (
          <div className="grid grid-cols-2 gap-1.5">
            <Labeled text={t('panelSetup.sourceText')}>
              <input
                value={src.text ?? ''}
                maxLength={300}
                onChange={(e) => patchSource({ text: e.target.value })}
                className={inputCls}
              />
            </Labeled>
            <Labeled text={t('panelSetup.sourceAsOf')}>
              <input
                type="month"
                value={src.asOf ?? ''}
                onChange={(e) => patchSource({ asOf: e.target.value })}
                className={inputCls}
              />
            </Labeled>
          </div>
        ) : null}
        {src?.mode === 'fields' ? (
          <div className="grid grid-cols-2 gap-1.5">
            <select
              aria-label={t('panelSetup.sourceTextField')}
              value={src.textField ?? ''}
              onChange={(e) => patchSource({ textField: e.target.value })}
              className={selectCls}
            >
              <option value="">{t('panelSetup.sourceTextField')}</option>
              {fields.map((f) => (
                <option key={f.name} value={f.name}>
                  {labelOf(f.name)}
                </option>
              ))}
            </select>
            <select
              aria-label={t('panelSetup.sourceDateField')}
              value={src.dateField ?? ''}
              onChange={(e) => patchSource({ dateField: e.target.value })}
              className={selectCls}
            >
              <option value="">{t('panelSetup.sourceDateField')}</option>
              {dateFields.map((f) => (
                <option key={f.name} value={f.name}>
                  {labelOf(f.name)}
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </section>

      <section>
        <Heading>{t('panelSetup.previewHeading')}</Heading>
        {preview ? (
          <div className="rounded-lg border border-dashed border-border bg-surface-1 p-2.5 text-xs" data-testid="panel-preview">
            <p className="text-sm font-semibold text-ink-1">{preview.title}</p>
            {preview.subtitle ? <p className="text-2xs text-muted">{preview.subtitle}</p> : null}
            {preview.keyFacts.length ? (
              <dl className="mt-2 grid overflow-hidden rounded-md border border-border" style={{ gridTemplateColumns: `repeat(${preview.keyFacts.length}, minmax(0, 1fr))` }}>
                {preview.keyFacts.map((k, i) => (
                  <div key={i} className={`flex min-w-0 flex-col-reverse px-2 py-1.5 ${i ? 'border-l border-border' : ''}`}>
                    <dt className="text-2xs text-muted">{k.label}</dt>
                    <dd className="truncate text-sm font-semibold tabular-nums">{k.value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {preview.tabs[0] ? (
              <div className="mt-2">
                <p className="mb-1 text-2xs font-semibold uppercase tracking-wide text-muted">
                  {preview.tabs[0].labelIsKey ? t(`featurePanel.${preview.tabs[0].label}`) : preview.tabs[0].label}
                  {preview.tabs.length > 1 ? ` +${preview.tabs.length - 1}` : ''}
                </p>
                {preview.tabs[0].rows.slice(0, 4).map((r) => (
                  <div key={r.key} className="grid grid-cols-[90px_1fr] gap-2 border-b border-border py-1 last:border-b-0">
                    <span className="text-muted">{r.label}</span>
                    <span className="truncate">{r.value}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <p className="text-2xs text-muted">{t('panelSetup.previewNone')}</p>
        )}
      </section>
    </div>
  );
}

function Labeled({ text, children }: { text: string; children: React.ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="mb-0.5 block text-2xs text-muted">{text}</span>
      {children}
    </label>
  );
}

function move<T>(list: T[], from: number, to: number): T[] {
  const next = list.slice();
  const [x] = next.splice(from, 1);
  next.splice(to, 0, x as T);
  return next;
}

function MoveBtns({ i, n, onMove }: { i: number; n: number; onMove: (to: number) => void }) {
  const t = useT();
  return (
    <>
      <button type="button" disabled={i === 0} aria-label={t('panelSetup.moveUp')} title={t('panelSetup.moveUp')} onClick={() => onMove(i - 1)} className={smallBtn}>
        ↑
      </button>
      <button type="button" disabled={i === n - 1} aria-label={t('panelSetup.moveDown')} title={t('panelSetup.moveDown')} onClick={() => onMove(i + 1)} className={smallBtn}>
        ↓
      </button>
    </>
  );
}

function Heading({ children }: { children: React.ReactNode }) {
  return <h4 className="text-2xs font-semibold uppercase tracking-wide text-muted">{children}</h4>;
}
