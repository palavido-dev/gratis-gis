// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Owner settings for the feature panel layout of a layer's popup: title and subtitle, which photo fills
 * the header, up to three key facts, up to four tabs, where the data came from, and a live preview built
 * with the same function the apps draw from. Fields are always picked, never typed: the title and subtitle
 * are chips, and every other field comes from the same searchable list, by its friendly name.
 *
 * Nothing here is saved on its own; every change goes up through `onChange`.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  PANEL_MAX_KEY_FACTS,
  PANEL_MAX_TABS,
  applyFactFormat,
  buildPanelModel,
  factFormatOf,
  humanizeFieldName,
  suggestFactFormat,
  suggestPanel,
  type FeatureField,
  type MapLayerPopup,
  type MapLayerSource,
  type PanelFactFormat,
  type PanelHeaderPhoto,
  type PanelKeyFact,
  type PanelModel,
  type PanelSource,
  type PanelTab,
  type PopupPanelConfig,
} from '@gratis-gis/shared-types';
import { FieldChipInput } from '@/components/field-chip-input';
import { FieldSelect } from '@/components/field-select';
import { loadPanelLayerInfo, type PanelLayerInfo } from '@/lib/feature-panel-data';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import { fieldDisplayName } from '@/lib/use-field-labels';
import type { LayerMetadata } from './layer-metadata';

interface Props {
  value: MapLayerPopup;
  metadata: LayerMetadata;
  /** The layer's source, to read the field schema (labels, types) of a data layer. */
  source: MapLayerSource;
  onChange: (next: MapLayerPopup) => void;
}

const inputCls =
  'h-8 w-full rounded border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30';
const smallBtn =
  'h-7 shrink-0 rounded border border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-40';
const FORMATS: Array<Exclude<PanelFactFormat, 'custom'>> = ['asStored', 'number', 'currency', 'percent', 'short'];

export function PanelSetup({ value, metadata, source, onChange }: Props) {
  const t = useT();
  const locale = useLocale();
  const [info, setInfo] = useState<PanelLayerInfo | null>(null);
  const [before, setBefore] = useState<MapLayerPopup | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [more, setMore] = useState<Record<number, boolean>>({});
  // Currency picked by hand: the symbol is the owner's to type, so the box is open and waiting for it.
  const [currencyAt, setCurrencyAt] = useState<number | null>(null);
  const panel: PopupPanelConfig = value.panel ?? { keyFacts: [], tabs: [] };

  useEffect(() => {
    let live = true;
    if (source.kind === 'data-layer') {
      void loadPanelLayerInfo(source.itemId, source.layerKey).then((i) => live && setInfo(i));
    }
    return () => {
      live = false;
    };
  }, [source]);

  /** Every field the owner can pick, with its type. */
  const fields = useMemo(() => {
    const schema = info?.fields ?? [];
    if (schema.length > 0) return schema.filter((f) => !f.name.startsWith('_'));
    return metadata.fields
      .filter((n) => !n.startsWith('_'))
      .map((name) => ({ name, label: name, type: 'string', nullable: true }) as FeatureField);
  }, [info, metadata.fields]);
  const names = useMemo(() => fields.map((f) => f.name), [fields]);
  const labels = useMemo(() => {
    const out: Record<string, string> = { ...(metadata.fieldLabels ?? {}) };
    for (const f of fields) if (f.label && f.label.trim() && f.label.trim() !== f.name) out[f.name] = f.label.trim();
    return out;
  }, [fields, metadata.fieldLabels]);
  const typeOf = (name: string) => fields.find((f) => f.name === name)?.type;
  /** A chosen field the layer no longer has (a deleted or renamed-away field). Only judged once the schema is known. */
  const isMissing = (name: string | undefined) => !!name && names.length > 0 && !names.includes(name);

  const setPanel = (p: Partial<PopupPanelConfig>) => onChange({ ...value, mode: 'panel', panel: { ...panel, ...p } });

  /* ---- key facts ---- */
  const facts = panel.keyFacts;
  const setFact = (i: number, next: PanelKeyFact) => setPanel({ keyFacts: facts.map((k, j) => (j === i ? next : k)) });
  const patchFact = (i: number, patch: Partial<PanelKeyFact>) => setFact(i, { ...facts[i]!, ...patch });
  const dropKey = (k: PanelKeyFact, key: 'label' | 'prefix' | 'suffix' | 'decimals'): PanelKeyFact => {
    const { [key]: _gone, ...rest } = k;
    void _gone;
    return rest;
  };
  /** A key fact for a field, with the format and caption a "Suggest" would give it. */
  const newFact = (name: string): PanelKeyFact => {
    let k: PanelKeyFact = { field: name };
    if (typeOf(name) === 'number') k = applyFactFormat(k, suggestFactFormat(name, { sample: metadata.sampleProperties?.[name] }));
    if (!labels[name]) k.label = humanizeFieldName(name);
    return k;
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
  const dateNames = fields.filter((f) => f.type === 'date' || f.type === 'string').map((f) => f.name);

  /* ---- preview ---- */
  const sample = metadata.sampleProperties;
  const preview = useMemo<PanelModel | null>(() => {
    if (!sample) return null;
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (!zone) return null;
      return buildPanelModel({
        popup: value,
        fields: fields.map((f) => ({ ...f, nullable: true })) as FeatureField[],
        props: sample,
        layerTitle: t('panelSetup.layerTitle'),
        imported: info?.imported ?? null,
        locale,
        timeZone: zone,
      });
    } catch {
      return null;
    }
  }, [value, fields, sample, locale, t, info]);

  function suggest() {
    setBefore(value);
    const s = suggestPanel(
      fields,
      { overview: t('panelSetup.tabOverview'), details: t('panelSetup.tabDetails'), more: t('panelSetup.tabMore') },
      { sample: metadata.sampleProperties },
    );
    onChange({ ...value, mode: 'panel', titleTemplate: s.titleTemplate, panel: s.panel });
  }

  const previewNode = (
    <PanelPreview model={preview} photo={panel.headerPhoto ?? 'first'} locale={locale} />
  );

  return (
    <div className="@container" data-testid="panel-setup">
      <div className="grid gap-3 @2xl:grid-cols-[minmax(0,1fr)_320px] @2xl:items-start">
        <div className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={suggest} disabled={fields.length === 0} className={`${smallBtn} border-accent text-accent`}>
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
            <p className="basis-full text-2xs text-muted">{t('panelSetup.suggestHint')}</p>
          </div>

          <Card title={t('panelSetup.headerHeading')}>
            <Field label={t('panelSetup.titleHeading')}>
              <FieldChipInput
                ariaLabel={t('panelSetup.titleHeading')}
                value={value.titleTemplate}
                onChange={(titleTemplate) => onChange({ ...value, mode: 'panel', titleTemplate })}
                fields={names}
                labels={labels}
                formats={false}
                placeholder={t('panelSetup.titlePlaceholder')}
              />
              {preview ? <Shows text={preview.title} /> : null}
            </Field>
            <Field label={t('panelSetup.subtitleHeading')}>
              <FieldChipInput
                ariaLabel={t('panelSetup.subtitleHeading')}
                value={panel.subtitleTemplate ?? ''}
                onChange={(v) => {
                  const { subtitleTemplate: _s, ...rest } = panel;
                  void _s;
                  onChange({ ...value, mode: 'panel', panel: v === '' ? rest : { ...rest, subtitleTemplate: v } });
                }}
                fields={names}
                labels={labels}
                formats={false}
                placeholder={t('panelSetup.subtitlePlaceholder')}
              />
              {preview?.subtitle ? <Shows text={preview.subtitle} /> : null}
            </Field>
          </Card>

          <Card title={t('panelSetup.photoHeading')}>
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
          </Card>

          <Card title={t('panelSetup.factsHeading', { n: PANEL_MAX_KEY_FACTS })}>
            {facts.map((k, i) => {
              const realFmt = factFormatOf(k);
              const fmt: PanelFactFormat = currencyAt === i && (realFmt === 'custom' || realFmt === 'number') && !k.prefix ? 'currency' : realFmt;
              const numeric = typeOf(k.field) === 'number' || fmt !== 'asStored';
              return (
                <div key={i} className="space-y-1.5 rounded-md border border-border bg-surface-0 p-2">
                  <div className="flex items-center gap-1.5">
                    <FieldSelect
                      ariaLabel={t('panelSetup.factField', { n: i + 1 })}
                      value={k.field}
                      missing={isMissing(k.field)}
                      fields={names.includes(k.field) || !k.field ? names : [k.field, ...names]}
                      labels={labels}
                      onChange={(name) => setFact(i, newFact(name))}
                    />
                    <MoveBtns i={i} n={facts.length} onMove={(to) => setPanel({ keyFacts: move(facts, i, to) })} />
                    <button type="button" onClick={() => setPanel({ keyFacts: facts.filter((_, j) => j !== i) })} className={smallBtn}>
                      {t('panelSetup.remove')}
                    </button>
                  </div>
                  <div className={`grid gap-1.5 ${numeric ? 'grid-cols-2' : 'grid-cols-1'}`}>
                    <Labeled text={t('panelSetup.factLabel')}>
                      <input
                        value={k.label ?? ''}
                        placeholder={labels[k.field] ?? humanizeFieldName(k.field)}
                        onChange={(e) => setFact(i, e.target.value === '' ? dropKey(k, 'label') : { ...k, label: e.target.value })}
                        className={inputCls}
                      />
                    </Labeled>
                    {numeric ? (
                      <Labeled text={t('panelSetup.formatLabel')}>
                        <select
                          value={fmt}
                          onChange={(e) => {
                            const f = e.target.value as Exclude<PanelFactFormat, 'custom'>;
                            setFact(i, applyFactFormat(k, f));
                            if (f === 'currency') {
                              setCurrencyAt(i);
                              setMore({ ...more, [i]: true });
                            } else if (currencyAt === i) setCurrencyAt(null);
                          }}
                          className={inputCls}
                        >
                          {fmt === 'custom' ? <option value="custom">{t('panelSetup.format.custom')}</option> : null}
                          {FORMATS.map((f) => (
                            <option key={f} value={f}>
                              {t(`panelSetup.format.${f}`)}
                            </option>
                          ))}
                        </select>
                      </Labeled>
                    ) : null}
                  </div>
                  {numeric ? (
                    <>
                      <button
                        type="button"
                        aria-expanded={more[i] === true}
                        onClick={() => setMore({ ...more, [i]: !more[i] })}
                        className="text-2xs font-medium text-accent hover:underline"
                      >
                        {more[i] ? t('panelSetup.fewerOptions') : t('panelSetup.moreOptions')}
                      </button>
                      {more[i] ? (
                        <div className="grid grid-cols-2 gap-1.5">
                          <Labeled text={t('panelSetup.factDecimals')}>
                            <input
                              inputMode="numeric"
                              value={k.decimals ?? ''}
                              onChange={(e) => {
                                const n = e.target.value.trim();
                                if (n === '') setFact(i, dropKey(k, 'decimals'));
                                else if (/^\d{1,2}$/.test(n) && Number(n) <= 20) patchFact(i, { decimals: Number(n) });
                              }}
                              className={inputCls}
                            />
                          </Labeled>
                          <span />
                          <Labeled text={t('panelSetup.factPrefix')}>
                            <input
                              value={k.prefix ?? ''}
                              maxLength={20}
                              autoFocus={currencyAt === i && !k.prefix}
                              onChange={(e) => setFact(i, e.target.value === '' ? dropKey(k, 'prefix') : { ...k, prefix: e.target.value })}
                              className={inputCls}
                            />
                          </Labeled>
                          <Labeled text={t('panelSetup.factSuffix')}>
                            <input
                              value={k.suffix ?? ''}
                              maxLength={20}
                              onChange={(e) => setFact(i, e.target.value === '' ? dropKey(k, 'suffix') : { ...k, suffix: e.target.value })}
                              className={inputCls}
                            />
                          </Labeled>
                          <label className="flex items-center gap-1 text-2xs text-ink-1">
                            <input type="checkbox" checked={k.grouping === true} onChange={(e) => patchFact(i, { grouping: e.target.checked })} />
                            {t('panelSetup.factGrouping')}
                          </label>
                          <label className="flex items-center gap-1 text-2xs text-ink-1">
                            <input type="checkbox" checked={k.compact === true} onChange={(e) => patchFact(i, { compact: e.target.checked })} />
                            {t('panelSetup.factCompact')}
                          </label>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              );
            })}
            {facts.length < PANEL_MAX_KEY_FACTS ? (
              <FieldSelect
                variant="add"
                ariaLabel={t('panelSetup.addFact')}
                value=""
                placeholder={t('panelSetup.addFact')}
                fields={names}
                labels={labels}
                onChange={(name) => setPanel({ keyFacts: [...facts, newFact(name)] })}
              />
            ) : null}
          </Card>

          <Card title={t('panelSetup.tabsHeading', { n: PANEL_MAX_TABS })}>
            <p className="text-2xs text-muted">{tabs.length === 0 ? t('panelSetup.tabsAuto') : t('panelSetup.tabsHint')}</p>
            {tabs.map((tab, i) => (
              <div key={tab.id} className="space-y-1.5 rounded-md border border-border bg-surface-0 p-2">
                <div className="flex items-center gap-1.5">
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
                <ul className="flex flex-wrap items-center gap-1">
                  {tab.fields.map((f) => (
                    <li
                      key={f}
                      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-2xs text-ink-1 ${isMissing(f) ? 'border-warn bg-warn/10 line-through decoration-warn' : 'border-accent/40 bg-accent/10'}`}
                      title={isMissing(f) ? t('fieldChips.missingHint', { name: f }) : f}
                    >
                      {fieldDisplayName(f, labels, names)}
                      <button
                        type="button"
                        aria-label={t('fieldChips.removeField', { name: fieldDisplayName(f, labels, names) })}
                        onClick={() => setTab(i, { fields: tab.fields.filter((x) => x !== f) })}
                        className="text-muted hover:text-danger"
                      >
                        ×
                      </button>
                    </li>
                  ))}
                  <li>
                    <FieldSelect
                      variant="add"
                      ariaLabel={t('panelSetup.tabAddField')}
                      value=""
                      placeholder={t('panelSetup.tabAddField')}
                      fields={names}
                      labels={labels}
                      exclude={tab.fields}
                      onChange={(name) => setTab(i, { fields: [...tab.fields, name] })}
                    />
                  </li>
                </ul>
              </div>
            ))}
            <button type="button" disabled={tabs.length >= PANEL_MAX_TABS} onClick={addTab} className={`${smallBtn} border-dashed border-accent text-accent`}>
              {t('panelSetup.addTab')}
            </button>
          </Card>

          <Card title={t('panelSetup.sourceHeading')}>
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
                  <input value={src.text ?? ''} maxLength={300} onChange={(e) => patchSource({ text: e.target.value })} className={inputCls} />
                </Labeled>
                <Labeled text={t('panelSetup.sourceAsOf')}>
                  <input type="month" value={src.asOf ?? ''} onChange={(e) => patchSource({ asOf: e.target.value })} className={inputCls} />
                </Labeled>
              </div>
            ) : null}
            {src?.mode === 'fields' ? (
              <div className="grid grid-cols-2 gap-1.5">
                <Labeled text={t('panelSetup.sourceTextField')}>
                  <FieldSelect
                    ariaLabel={t('panelSetup.sourceTextField')}
                    value={src.textField ?? ''}
                    missing={isMissing(src.textField)}
                    fields={names}
                    labels={labels}
                    onChange={(name) => patchSource({ textField: name })}
                  />
                </Labeled>
                <Labeled text={t('panelSetup.sourceDateField')}>
                  <FieldSelect
                    ariaLabel={t('panelSetup.sourceDateField')}
                    value={src.dateField ?? ''}
                    missing={isMissing(src.dateField)}
                    fields={dateNames}
                    labels={labels}
                    onChange={(name) => patchSource({ dateField: name })}
                  />
                </Labeled>
              </div>
            ) : null}
          </Card>
        </div>

        {/* Wide: the preview sits beside the form and stays in view while the form scrolls. */}
        <aside className="hidden @2xl:sticky @2xl:top-2 @2xl:block" aria-label={t('panelSetup.previewHeading')}>
          <h4 className="mb-1 text-2xs font-semibold uppercase tracking-wide text-muted">{t('panelSetup.previewHeading')}</h4>
          {previewNode}
        </aside>
      </div>

      {/* Narrow: a bar pinned to the bottom, one tap from the full preview. */}
      <div className="sticky bottom-0 z-10 -mx-3 mt-3 border-t border-border bg-surface-1 px-3 py-2 shadow-raised @2xl:hidden" data-testid="panel-preview-bar">
        <button
          type="button"
          aria-expanded={previewOpen}
          aria-controls="panel-preview-drawer"
          onClick={() => setPreviewOpen((o) => !o)}
          className="flex w-full items-center justify-between gap-2 text-left text-xs"
        >
          <span className="min-w-0 truncate">
            <span className="font-semibold text-ink-1">{t('panelSetup.previewHeading')}</span>
            {preview ? <span className="text-muted">{`  ${preview.title}${preview.keyFacts.length ? ' · ' + preview.keyFacts.map((k) => k.value).join(' · ') : ''}`}</span> : null}
          </span>
          <span className="shrink-0 font-medium text-accent">{previewOpen ? t('panelSetup.previewHide') : t('panelSetup.previewShow')}</span>
        </button>
        {previewOpen ? (
          <div id="panel-preview-drawer" className="mt-2 max-h-[55vh] overflow-y-auto">
            {previewNode}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The panel as the apps will draw it, from the same model, so what the owner sees is what viewers get. */
function PanelPreview({ model, photo, locale }: { model: PanelModel | null; photo: PanelHeaderPhoto; locale: string }) {
  const t = useT();
  const [tab, setTab] = useState(0);
  const [allRows, setAllRows] = useState(false);
  if (!model) return <p className="text-2xs text-muted">{t('panelSetup.previewNone')}</p>;
  const at = Math.min(tab, model.tabs.length - 1);
  const cur = model.tabs[at];
  const src = model.source;
  const rowText = (r: PanelModel['tabs'][number]['rows'][number]): string => {
    if (r.kind === 'date') return fmtDate(r.value, r.value.split('-').length > 2 ? 'day' : 'month', locale);
    if (r.kind === 'bool') return r.value === 'true' ? t('featurePanel.yes') : t('featurePanel.no');
    return r.value;
  };
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-surface-1 text-xs" data-testid="panel-preview">
      {photo !== 'none' ? (
        <div className="flex h-16 items-center justify-center bg-surface-2 text-2xs text-muted">{t('panelSetup.previewPhoto')}</div>
      ) : null}
      <div className="px-3 pb-2 pt-2.5">
        <p className="text-sm font-semibold text-ink-1">{model.title}</p>
        {model.subtitle ? <p className="text-2xs text-muted">{model.subtitle}</p> : null}
        {model.keyFacts.length ? (
          <dl
            className="mt-2 grid overflow-hidden rounded-md border border-border"
            style={{ gridTemplateColumns: `repeat(${model.keyFacts.length}, minmax(0, 1fr))` }}
          >
            {model.keyFacts.map((k, i) => (
              <div key={i} className={`flex min-w-0 flex-col-reverse px-2 py-1.5 ${i ? 'border-l border-border' : ''}`}>
                <dt className="truncate text-2xs text-muted">{k.label}</dt>
                <dd className="truncate text-sm font-semibold tabular-nums text-ink-1">{k.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {model.showTabBar ? (
          <div role="tablist" className="mt-2 flex gap-1 overflow-x-auto border-b border-border">
            {model.tabs.map((x, i) => (
              <button
                key={x.id}
                type="button"
                role="tab"
                aria-selected={i === at}
                onClick={() => setTab(i)}
                className={`whitespace-nowrap border-b-2 px-2 py-1.5 text-2xs font-semibold ${i === at ? 'border-accent text-ink-1' : 'border-transparent text-muted'}`}
              >
                {x.labelIsKey ? t(`featurePanel.${x.label}`) : x.label || t('panelSetup.tabUnnamed')}
              </button>
            ))}
          </div>
        ) : null}
        {cur ? (
          <div className="mt-1">
            {(allRows ? cur.rows : cur.rows.slice(0, 6)).map((r) => (
              <div key={r.key} className="grid grid-cols-[96px_1fr] gap-2 border-b border-border py-1 last:border-b-0">
                <span className="truncate text-muted">{r.label}</span>
                <span className="truncate">{rowText(r)}</span>
              </div>
            ))}
            {cur.rows.length > 6 ? (
              <button type="button" onClick={() => setAllRows((a) => !a)} className="py-1 text-2xs font-medium text-accent hover:underline">
                {allRows
                  ? t('panelSetup.previewFewer')
                  : t(cur.rows.length - 6 === 1 ? 'panelSetup.previewMoreOne' : 'panelSetup.previewMoreMany', { n: cur.rows.length - 6 })}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {src ? (
        <div className="border-t border-border bg-surface-2 px-3 py-1.5 text-2xs text-muted">
          {src.kind === 'imported' ? t('panelSetup.previewImported') : t('panelSetup.previewSource')}{' '}
          <b className="font-semibold text-ink-1">{src.text}</b>
          {src.date ? ` · ${fmtDate(src.date.value, src.date.precision, locale)}` : ''}
        </div>
      ) : null}
    </div>
  );
}

function fmtDate(value: string, precision: 'day' | 'month' | 'text', locale: string): string {
  if (precision === 'text') return value;
  const d = new Date(precision === 'month' ? `${value}-01T12:00:00` : `${value}T12:00:00`);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(locale, precision === 'month' ? { month: 'short', year: 'numeric' } : { dateStyle: 'medium' });
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border border-border p-3">
      <h4 className="text-2xs font-semibold uppercase tracking-wide text-muted">{title}</h4>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <span className="block text-2xs font-medium text-ink-1">{label}</span>
      {children}
    </div>
  );
}

function Shows({ text }: { text: string }) {
  const t = useT();
  return <p className="truncate text-2xs text-muted">{t('panelSetup.showsLine', { text })}</p>;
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
