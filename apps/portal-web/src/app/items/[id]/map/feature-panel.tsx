// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * The feature panel: what a tap on a feature shows for a layer whose popup
 * layout is `panel`. A photo header, up to three key facts, tabs, and a line
 * saying where the data came from.
 *
 * Everything the panel says about the feature comes from `buildPanelModel`
 * (packages/shared-types), the same function the phone apps draw from. This
 * file only loads the extra pieces (the feature, the field schema,
 * attachments, related records) and draws the result.
 *
 * Wide screens dock it at the left of the map; narrow ones use a bottom sheet.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildPanelModel,
  type FeatureAttachment,
  type MapLayer,
  type PanelDate,
  type PanelModel,
  type PanelRow,
} from '@gratis-gis/shared-types';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import {
  loadPanelAttachments,
  loadPanelLayerInfo,
  panelAttachmentUrl,
  pickHeaderPhoto,
  type PanelLayerInfo,
} from '@/lib/feature-panel-data';
import { loadPopupRelated, type PopupRelatedGroup } from '@/lib/popup-related';
import { peekCachedUserName, prefetchUserNames } from '@/lib/user-name-cache';

export interface FeaturePanelTarget {
  layer: MapLayer;
  featureId: string;
  /** Properties the tile carried; the full read replaces them. */
  fallbackProps: Record<string, unknown>;
}

interface Props {
  target: FeaturePanelTarget;
  /** Edit button shown when the viewer may edit this layer. */
  canEdit: boolean;
  onEdit: () => void;
  onZoom: () => void;
  onClose: () => void;
}

const EXPR_PREFIX = 'expr.';

function pathId(id: string): string {
  return encodeURIComponent(id);
}

/** A day, month or free text as the viewer's language writes it. */
function formatPanelDate(d: PanelDate, locale: string): string {
  try {
    if (d.precision === 'day') {
      const [y, m, day] = d.value.split('-').map(Number) as [number, number, number];
      return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, day)));
    }
    if (d.precision === 'month') {
      const [y, m] = d.value.split('-').map(Number) as [number, number];
      return new Intl.DateTimeFormat(locale, { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, 1)));
    }
  } catch {
    /* show the value as it is */
  }
  return d.value;
}

export function FeaturePanel({ target, canEdit, onEdit, onZoom, onClose }: Props) {
  const t = useT();
  const locale = useLocale();
  const { layer, featureId, fallbackProps } = target;
  const source = layer.source.kind === 'data-layer' ? layer.source : null;
  const itemId = source?.itemId ?? '';
  const layerKey = source?.layerKey;

  const [props, setProps] = useState<Record<string, unknown>>(fallbackProps);
  const [info, setInfo] = useState<PanelLayerInfo | null>(null);
  const [atts, setAtts] = useState<FeatureAttachment[]>([]);
  const [related, setRelated] = useState<PopupRelatedGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<string>('');
  const [showAll, setShowAll] = useState(false);
  const [openRows, setOpenRows] = useState<Set<string>>(new Set());
  const [nameTick, setNameTick] = useState(0);
  // Photos that failed to load; the panel drops them instead of showing a broken image.
  const [badPhotos, setBadPhotos] = useState<Set<string>>(new Set());
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let live = true;
    setProps(fallbackProps);
    setInfo(null);
    setAtts([]);
    setRelated([]);
    setLoading(true);
    setTab('');
    setShowAll(false);
    setOpenRows(new Set());
    setBadPhotos(new Set());
    if (!source) {
      setLoading(false);
      return;
    }
    const url = layerKey
      ? `/api/portal/items/${pathId(itemId)}/layers/${encodeURIComponent(layerKey)}/features?entity=${encodeURIComponent(featureId)}`
      : `/api/portal/items/${pathId(itemId)}/features?entity=${encodeURIComponent(featureId)}`;
    void (async () => {
      const [fc, layerInfo] = await Promise.all([
        fetch(url, { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null) as Promise<{ features?: Array<{ properties?: Record<string, unknown> }> } | null>,
        loadPanelLayerInfo(itemId, layerKey),
      ]);
      if (!live) return;
      const fetched = fc?.features?.[0]?.properties ?? fallbackProps;
      // Expression fields come only from the tile; the read carries stored attributes.
      const merged: Record<string, unknown> = { ...fetched };
      for (const [k, v] of Object.entries(fallbackProps)) if (k.startsWith(EXPR_PREFIX)) merged[k] = v;
      setProps(merged);
      setInfo(layerInfo);
      setLoading(false);
      const ids = [merged['_edited_by'], merged['_created_by']].filter((x): x is string => typeof x === 'string');
      if (ids.length) {
        prefetchUserNames(ids);
        window.setTimeout(() => live && setNameTick((n) => n + 1), 700);
      }
      if (layerKey) {
        void loadPanelAttachments(itemId, layerKey, featureId).then((rows) => live && setAtts(rows));
        void loadPopupRelated(itemId, layerKey, featureId, locale).then((g) => live && setRelated(g));
      }
    })();
    return () => {
      live = false;
    };
    // The feature identifies the load; the rest are stable for it.
     
  }, [layer.id, featureId]);

  // Closing hands the keyboard back to the map, so Tab and the arrow keys carry on from there.
  const closePanel = () => {
    const canvas = rootRef.current?.parentElement?.querySelector<HTMLElement>('canvas.maplibregl-canvas');
    onClose();
    canvas?.focus({ preventScroll: true });
  };
  const closeRef = useRef(closePanel);
  closeRef.current = closePanel;

  // Opening (or switching feature) moves the keyboard into the panel.
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, [layer.id, featureId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = e.target as HTMLElement | null;
      // Escape in a search box or form field belongs to that field.
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      // Escape inside a dialog (share, layer settings) belongs to the dialog. Only focus in the panel,
      // on the map or on the page itself closes the panel.
      if (el?.closest('[role="dialog"],[role="alertdialog"]')) return;
      const root = rootRef.current;
      const inPanel = !!el && !!root?.contains(el);
      const onMap = !!el && !!root?.parentElement?.contains(el);
      if (!(inPanel || onMap || el === document.body)) return;
      closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const model: PanelModel = useMemo(
    () =>
      buildPanelModel({
        popup: layer.popup,
        fields: info?.fields ?? [],
        props,
        layerTitle: layer.title || layer.id,
        imported: info?.imported ?? null,
        locale,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userName: (id) => peekCachedUserName(id) ?? undefined,
      }),
    // nameTick re-runs this once the editor's name has loaded.
     
    [layer.popup, layer.title, layer.id, info, props, locale, nameTick],
  );

  const headerPhoto = layerKey ? pickHeaderPhoto(atts, model.headerPhoto) : null;
  const images = atts.filter((a) => a.mime.startsWith('image/') && a.mime !== 'image/svg+xml');
  const attUrl = (id: string) => panelAttachmentUrl(itemId, layerKey ?? '', featureId, id);

  const tabs: Array<{ id: string; label: string; count?: number }> = [
    ...model.tabs.map((x) => ({ id: x.id, label: x.labelIsKey ? t(`featurePanel.${x.label}`) : x.label })),
    ...(atts.length ? [{ id: '~att', label: t('featurePanel.attachments'), count: atts.length }] : []),
    ...related.map((g, i) => ({ id: `~rel${i}`, label: g.label, count: g.count })),
  ];
  const activeTab = tabs.some((x) => x.id === tab) ? tab : (tabs[0]?.id ?? '');
  const showTabBar = tabs.length > 1;

  const rowValue = (r: PanelRow): string => {
    if (r.kind === 'date') {
      const [y, m, d] = r.value.split('-');
      return formatPanelDate({ precision: d ? 'day' : 'month', value: r.value }, locale) || `${y}-${m}`;
    }
    if (r.kind === 'bool') return r.value === 'true' ? t('featurePanel.yes') : t('featurePanel.no');
    return r.value;
  };

  const sourceLine = (): string | null => {
    const s = model.source;
    if (!s) return null;
    const date = s.date ? formatPanelDate(s.date, locale) : '';
    if (s.kind === 'imported') {
      if (s.text && date) return t('featurePanel.importedFile', { file: s.text, date });
      if (s.text) return t('featurePanel.importedFileOnly', { file: s.text });
      return date ? t('featurePanel.importedDate', { date }) : null;
    }
    if (s.text && date) return t('featurePanel.sourceTextDate', { text: s.text, date });
    if (s.text) return t('featurePanel.sourceText', { text: s.text });
    return date ? t('featurePanel.sourceDate', { date }) : null;
  };
  const editedLine = (): string | null => {
    const e = model.edited;
    if (!e) return null;
    const date = formatPanelDate(e.at, locale);
    if (e.kind === 'edited') return e.by ? t('featurePanel.editedBy', { name: e.by, date }) : t('featurePanel.edited', { date });
    return e.by ? t('featurePanel.createdBy', { name: e.by, date }) : t('featurePanel.created', { date });
  };
  const src = sourceLine();
  const edit = editedLine();

  const activeModelTab = model.tabs.find((x) => x.id === activeTab);
  const relIndex = activeTab.startsWith('~rel') ? Number(activeTab.slice(4)) : -1;

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label={model.title}
      data-testid="feature-panel"
      tabIndex={-1}
      className="absolute outline-none inset-x-0 bottom-0 z-20 flex h-[72%] flex-col overflow-hidden rounded-t-2xl border border-border bg-surface-1 text-ink-1 shadow-raised md:inset-x-auto md:bottom-3 md:left-3 md:top-3 md:h-auto md:w-[350px] md:rounded-xl"
    >
      <div className="flex-1 overflow-y-auto">
        {headerPhoto && !badPhotos.has(headerPhoto.id) ? (
          <div className="relative h-[132px] w-full bg-surface-2">
            { }
            <img
              src={attUrl(headerPhoto.id)}
              alt=""
              className="h-full w-full object-cover"
              onError={() => setBadPhotos((prev) => new Set(prev).add(headerPhoto.id))}
            />
            {images.length > 1 ? (
              <span className="absolute bottom-2 right-2 rounded-full bg-black/75 px-2 py-0.5 text-xs font-semibold text-white">
                {t('featurePanel.photoCount', { n: images.length })}
              </span>
            ) : null}
          </div>
        ) : null}
        <div className="relative px-3.5 pb-1 pt-3">
          <h2 className="pr-8 text-[17px] font-semibold leading-tight">{model.title}</h2>
          {model.subtitle ? <p className="mt-0.5 text-[12.5px] text-muted">{model.subtitle}</p> : null}
          <button
            type="button"
            onClick={closePanel}
            aria-label={t('featurePanel.close')}
            className="absolute right-2 top-2 h-9 w-9 rounded-lg text-lg text-muted hover:bg-surface-2"
          >
            ×
          </button>
        </div>

        {model.keyFacts.length ? (
          <dl
            className="mx-3.5 mb-1 mt-2 grid overflow-hidden rounded-[10px] border border-border"
            style={{ gridTemplateColumns: `repeat(${model.keyFacts.length}, minmax(0, 1fr))` }}
          >
            {model.keyFacts.map((k, i) => (
              // The label comes first for screen readers; flex-col-reverse keeps the value on top.
              <div key={i} className={`flex min-w-0 flex-col-reverse px-2.5 py-2 ${i ? 'border-l border-border' : ''}`} title={k.full}>
                <dt className="mt-0.5 text-[11.5px] text-muted">{k.label}</dt>
                <dd className="truncate text-[19px] font-semibold leading-tight tabular-nums">{k.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        <div className="flex gap-2 px-3.5 pb-1 pt-2">
          {canEdit ? (
            <button
              type="button"
              onClick={onEdit}
              className="min-h-9 flex-1 rounded-lg border border-accent bg-accent px-2 text-[12.5px] font-semibold text-accent-foreground"
            >
              {t('featurePanel.edit')}
            </button>
          ) : null}
          <button
            type="button"
            onClick={onZoom}
            className="min-h-9 flex-1 rounded-lg border border-border bg-surface-1 px-2 text-[12.5px] font-semibold"
          >
            {t('featurePanel.zoomTo')}
          </button>
        </div>

        {showTabBar ? (
          <div
            role="tablist"
            onKeyDown={(e) => {
              const at = tabs.findIndex((x) => x.id === activeTab);
              const to =
                e.key === 'ArrowRight' ? (at + 1) % tabs.length
                : e.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length
                : e.key === 'Home' ? 0
                : e.key === 'End' ? tabs.length - 1
                : -1;
              if (to < 0) return;
              e.preventDefault();
              setTab(tabs[to]!.id);
              e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
            }}
            className="mt-1.5 flex gap-0.5 overflow-x-auto border-b border-border px-3.5 pt-1">
            {tabs.map((x) => (
              <button
                key={x.id}
                type="button"
                role="tab"
                id={`fp-tab-${x.id}`}
                aria-controls="fp-tabpanel"
                tabIndex={x.id === activeTab ? 0 : -1}
                aria-selected={x.id === activeTab}
                onClick={() => setTab(x.id)}
                className={`min-h-9 whitespace-nowrap border-b-2 px-2.5 pb-2.5 pt-2 text-[13px] font-semibold ${
                  x.id === activeTab ? 'border-accent text-ink-1' : 'border-transparent text-muted'
                }`}
              >
                {x.label}
                {x.count !== undefined ? (
                  <span className="ml-1.5 rounded-full bg-surface-2 px-1.5 py-px text-[11px] text-muted">{x.count}</span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}

        <div role="tabpanel" id="fp-tabpanel" aria-labelledby={showTabBar ? `fp-tab-${activeTab}` : undefined} className="px-3.5 pb-3 pt-1.5">
          {loading && model.tabs.length === 0 ? (
            <p className="py-3 text-sm text-muted">{t('featurePanel.loading')}</p>
          ) : null}
          {activeModelTab ? (
            <>
              {activeModelTab.rows
                .slice(0, activeModelTab.previewCount !== null && !showAll ? activeModelTab.previewCount : undefined)
                .map((r) => {
                  const open = openRows.has(r.key);
                  return (
                    <div key={r.key} className="grid grid-cols-[104px_1fr] gap-2.5 border-b border-border py-2 last:border-b-0">
                      <div className="text-[12.5px] text-muted">{r.label}</div>
                      <div className="min-w-0 break-words">
                        <div className={r.long && !open ? 'line-clamp-2' : ''}>{rowValue(r)}</div>
                        {r.long ? (
                          <button
                            type="button"
                            onClick={() =>
                              setOpenRows((prev) => {
                                const next = new Set(prev);
                                if (next.has(r.key)) next.delete(r.key);
                                else next.add(r.key);
                                return next;
                              })
                            }
                            className="min-h-8 text-xs font-semibold text-accent"
                          >
                            {open ? t('featurePanel.less') : t('featurePanel.more')}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              {activeModelTab.previewCount !== null ? (
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  className="min-h-8 pt-1 text-xs font-semibold text-accent"
                >
                  {showAll ? t('featurePanel.showFewer') : t('featurePanel.showAll', { n: activeModelTab.rows.length })}
                </button>
              ) : null}
            </>
          ) : null}

          {activeTab === '~att' ? (
            <div className="grid grid-cols-3 gap-1.5 pt-2">
              {atts.map((a) =>
                a.mime.startsWith('image/') && a.mime !== 'image/svg+xml' && !badPhotos.has(a.id) ? (
                  <a key={a.id} href={attUrl(a.id)} target="_blank" rel="noopener noreferrer" className="block aspect-square overflow-hidden rounded-lg bg-surface-2">
                    { }
                    <img
                      src={attUrl(a.id)}
                      alt={a.fileName}
                      loading="lazy"
                      className="h-full w-full object-cover"
                      onError={() => setBadPhotos((prev) => new Set(prev).add(a.id))}
                    />
                  </a>
                ) : (
                  <a
                    key={a.id}
                    href={attUrl(a.id)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex aspect-square flex-col items-center justify-center rounded-lg bg-surface-2 p-1 text-center text-[11px] text-muted"
                  >
                    <span className="line-clamp-3 break-all">{a.fileName}</span>
                  </a>
                ),
              )}
            </div>
          ) : null}

          {relIndex >= 0 && related[relIndex] ? (
            <ul className="pt-1.5 text-[13px]">
              {related[relIndex]!.lines.map((l, i) => (
                <li key={i} className="border-b border-border py-2 last:border-b-0">
                  {l}
                </li>
              ))}
            </ul>
          ) : null}

          {!loading && tabs.length === 0 ? <p className="py-3 text-sm text-muted">{t('featurePanel.empty')}</p> : null}
        </div>
      </div>

      {src || edit ? (
        <div className="shrink-0 border-t border-border bg-surface-2 px-3.5 py-2 text-xs text-muted">
          {src ? <div className="text-ink-1">{src}</div> : null}
          {edit ? <div className={src ? 'mt-0.5 text-[11.5px]' : ''}>{edit}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
