// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  ChevronUp,
  Circle,
  GripVertical,
  List,
  ListChecks,
  Minus,
  Paperclip,
  Pencil,
  Plus,
  Spline,
  Square,
  Table2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  UploadProgressPanel,
  type UploadBusy,
} from '@/components/upload-progress-panel';
import {
  resumableUpload,
  resumableUploadErrorText,
} from '@/lib/resumable-upload';
import { CreateSharedPickListDialog } from './create-shared-pick-list-dialog';
import { TileSettingsSection } from './tile-settings-section';
import { finalIdentifier, typingIdentifier } from '@/lib/identifier-input';
import { isUntouchedNewLayer } from '@/lib/untouched-new-layer';
import { StableKeys } from '@/lib/stable-keys';
import { useT } from '@/lib/i18n/locale-context';
import type {
  FeatureField,
  FeatureFieldDisplay,
  FeatureFieldStorage,
  FeatureFieldType,
  DataLayerDataV3,
  DataLayerSublayer,
  FieldDomain,
  LayerGeometryType,
} from '@gratis-gis/shared-types';

/**
 * Inline builder for multi-layer feature services.
 *
 * Produces a `DataLayerDataV3` that the /items/new wizard POSTs to
 * /api/items at create time. Each layer is either a spatial layer
 * (point/line/polygon) or an attribute-only "table" used for related
 * records. Tables can declare a parent layer + FK column so the
 * relationship is captured at the same time the schema is.
 *
 * Schema edits are pure metadata since the observation-log pivot;
 * for now the v3 blob lands in item.data as-is and the detail page
 * surfaces what's there.
 */
interface Props {
  value: DataLayerDataV3;
  onChange: (next: DataLayerDataV3) => void;
  /** Saved attachment count per layer id, for the notice shown when
   *  attachments are switched off on a layer that already has some.
   *  Absent on the create wizard. */
  attachmentCounts?: Record<string, number>;
  /** Extra controls for a layer whose attachments are off and saved
   *  as off but still hold some (download all, delete all). */
  renderAttachmentActions?: (layer: DataLayerSublayer) => React.ReactNode;
  /** Whether this person may change "let assistants plan edits" (the owner or an admin). Absent on the create wizard, where they own the layer. */
  canSetAssistantEdit?: boolean;
  /**
   * When the user imports a server-staged spatial file (one upload
   * via /ingest/stage), the builder collects per-layer mappings of
   * { layerId -> sourceLayerName } against the returned stagingId so
   * the wizard's Create-item handler can fan out per-layer ingest
   * without re-uploading. Builder state is reset on remount, so the
   * wizard mirrors these into its own state to survive across the
   * Create-item async boundary.
   */
  onPendingFileImport?: (entry: PendingFileImport) => void;
}

function randomId(prefix: string): string {
  // Short opaque ids for layers. Not globally unique, just stable per
  // wizard session: the backend will assign its own uuids when it
  // No DDL runs: features are keyed by scope, not by a per-layer table.
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

// The full clean-up, for names derived from a label and for a table
// name box on blur. The boxes themselves use typingIdentifier while
// typing; see lib/identifier-input.ts.
function slugify(label: string): string {
  return finalIdentifier(label, 'layer');
}

function newLayer(
  geometryType: LayerGeometryType,
  defaultLabel: string,
): DataLayerSublayer {
  return {
    id: randomId(geometryType === null ? 'tbl' : 'lyr'),
    label: defaultLabel,
    name: slugify(defaultLabel),
    geometryType,
    fields: [],
    editingEnabled: true,
    attachmentsEnabled: false,
  };
}

function newField(): FeatureField {
  return {
    name: '',
    type: 'string',
    label: '',
    nullable: true,
  };
}

export function DataLayerBuilder({
  value,
  onChange,
  attachmentCounts,
  renderAttachmentActions,
  canSetAssistantEdit,
  onPendingFileImport,
}: Props) {
  const t = useT();
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  // Monotonic counters that LayerCard observes to force-collapse /
  // force-expand. Bumping either causes a single state change in every
  // card simultaneously without lifting their open/closed state up here.
  const [collapseAllSignal, setCollapseAllSignal] = useState(0);
  const [expandAllSignal, setExpandAllSignal] = useState(0);

  const geometryOptions = useMemo(
    () => [
      { value: 'point' as const, label: t('layerBuilder.geomPoint'), Icon: Circle, short: t('layerBuilder.geomPointShort') },
      { value: 'line' as const, label: t('layerBuilder.geomLine'), Icon: Spline, short: t('layerBuilder.geomLineShort') },
      { value: 'polygon' as const, label: t('layerBuilder.geomPolygon'), Icon: Square, short: t('layerBuilder.geomPolygonShort') },
      { value: null, label: t('layerBuilder.geomTable'), Icon: Table2, short: t('layerBuilder.geomTableShort') },
    ],
    [t],
  );

  const layers = value.layers;

  const spatialLayers = useMemo(
    () => layers.filter((l) => l.geometryType !== null),
    [layers],
  );

  const updateLayers = useCallback(
    (nextLayers: DataLayerSublayer[]) => {
      onChange({ ...value, layers: nextLayers });
    },
    [onChange, value],
  );
  // The latest value and onChange, for the import panel. Its upload
  // can take minutes and ends by calling the callback it started
  // with; reading this ref keeps edits made meanwhile instead of
  // writing back the snapshot from before the upload.
  const latestRef = useRef({ value, onChange });
  latestRef.current = { value, onChange };

  // Ids of layers made by Add layer in this session, so Import only
  // ever drops one of those (never a layer that was already saved).
  const addedIdsRef = useRef(new Set<string>());

  const addLayer = useCallback(
    (geometryType: LayerGeometryType) => {
      const defaultLabel =
        geometryType === null
          ? t('layerBuilder.newTable')
          : t('layerBuilder.newLayer', { geometry: geometryType });
      const created = newLayer(geometryType, defaultLabel);
      addedIdsRef.current.add(created.id);
      updateLayers([...layers, created]);
      setAddOpen(false);
    },
    [layers, t, updateLayers],
  );

  const removeLayer = useCallback(
    (id: string) => {
      // Also clean up any layers that pointed at this one as a parent.
      // With exactOptionalPropertyTypes we can't assign `undefined` to an
      // optional prop: build the cleared copy by destructuring instead.
      const next = layers
        .filter((l) => l.id !== id)
        .map((l) => {
          if (l.parentLayerId !== id) return l;
          const { parentLayerId: _p, parentFkColumn: _fk, ...rest } = l;
          void _p;
          void _fk;
          return rest;
        });
      updateLayers(next);
    },
    [layers, updateLayers],
  );

  const patchLayer = useCallback(
    (id: string, patch: Partial<DataLayerSublayer>) => {
      updateLayers(
        layers.map((l) => (l.id === id ? { ...l, ...patch } : l)),
      );
    },
    [layers, updateLayers],
  );

  const replaceLayer = useCallback(
    (id: string, next: DataLayerSublayer) => {
      // Full replacement: use this (not patchLayer) when you need to
      // *remove* an optional key like parentLayerId, because the spread
      // in patchLayer would merge it back in from the previous state.
      updateLayers(layers.map((l) => (l.id === id ? next : l)));
    },
    [layers, updateLayers],
  );

  return (
    <section className="space-y-3 rounded-lg border border-border bg-surface-1 p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-ink-0">
            {t('layerBuilder.sectionTitle')}
          </h2>
          <p className="text-xs text-muted">
            {t('layerBuilder.sectionIntro')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {layers.length > 1 ? (
            <div className="inline-flex overflow-hidden rounded-md border border-border">
              <button
                type="button"
                onClick={() => setCollapseAllSignal((v) => v + 1)}
                title={t('layerBuilder.collapseAllTitle')}
                className="inline-flex h-8 items-center gap-1 bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2"
              >
                <ChevronUp className="h-3 w-3" />
                {t('layerBuilder.collapseAll')}
              </button>
              <button
                type="button"
                onClick={() => setExpandAllSignal((v) => v + 1)}
                title={t('layerBuilder.expandAllTitle')}
                className="inline-flex h-8 items-center gap-1 border-l border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2"
              >
                <ChevronsUpDown className="h-3 w-3" />
                {t('layerBuilder.expandAll')}
              </button>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => setImportOpen((v) => !v)}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface-1 px-2.5 text-xs font-medium text-ink-1 hover:bg-surface-2"
          >
            <Upload className="h-3.5 w-3.5" />
            {t('layerBuilder.import')}
          </button>
          <div className="relative">
            <button
              type="button"
              onClick={() => setAddOpen((v) => !v)}
              className="inline-flex h-8 items-center gap-1 rounded-md bg-accent px-2.5 text-xs font-medium text-accent-foreground hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('layerBuilder.addLayer')}
              <ChevronDown className="h-3 w-3" />
            </button>
            {addOpen ? (
              <div
                role="menu"
                className="absolute right-0 top-full z-10 mt-1 w-44 overflow-hidden rounded-md border border-border bg-surface-1 shadow-card"
              >
                {geometryOptions.map(({ value: gt, label, Icon }) => (
                  <button
                    key={String(gt)}
                    type="button"
                    role="menuitem"
                    onClick={() => addLayer(gt)}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-ink-1 hover:bg-surface-2"
                  >
                    <Icon className="h-3.5 w-3.5 text-muted" />
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {importOpen ? (
        <ImportPanel
          onClose={() => setImportOpen(false)}
          onImport={(imported, pending) => {
            // Append rather than replace: authors can import into an
            // already-seeded builder without losing manually-defined
            // layers.
            // A layer made by Add layer in this builder session and
            // never touched is dropped, so it does not sit next to the
            // imported one. Saved layers are never dropped.
            const latest = latestRef.current;
            const all = latest.value.layers;
            const kept = all.filter((l) => {
              if (!addedIdsRef.current.has(l.id)) return true;
              const defaultLabel =
                l.geometryType === null
                  ? t('layerBuilder.newTable')
                  : t('layerBuilder.newLayer', { geometry: l.geometryType });
              return !isUntouchedNewLayer(
                l,
                defaultLabel,
                slugify(defaultLabel),
                all,
              );
            });
            latest.onChange({
              ...latest.value,
              layers: [...kept, ...imported],
            });
            // Forward the staged file so Create item, or Save schema
            // on an existing data layer, can load the features.
            if (pending && onPendingFileImport) {
              onPendingFileImport(pending);
            }
            setImportOpen(false);
          }}
        />
      ) : null}

      {layers.length === 0 ? (
        <div className="rounded-md border border-dashed border-border bg-surface-0 p-6 text-center text-xs text-muted">
          {t('layerBuilder.emptyLayersHtml', {
            addLayer: t('layerBuilder.addLayer'),
            importBtn: t('layerBuilder.import'),
          })}
        </div>
      ) : (
        <ul className="space-y-2">
          {layers.map((layer, idx) => (
            <li key={layer.id}>
              <LayerCard
                layer={layer}
                spatialLayers={spatialLayers}
                // Layer rows start collapsed regardless of count. A
                // 1.4M-feature parcel layer with 19 fields renders
                // a giant scroll if it's open by default; the user
                // explicitly expands the layer they want to edit.
                // Matches the Schema / Version History accordion
                // pattern elsewhere on the page.
                initialOpen={false}
                // idx is unused now but keep the var to avoid a
                // map-arg-rename diff when we wire something else
                // here (drag handle, focus management) later.
                {...(idx >= 0 ? {} : {})}
                collapseSignal={collapseAllSignal}
                expandSignal={expandAllSignal}
                attachmentCount={attachmentCounts?.[layer.id] ?? 0}
                renderAttachmentActions={renderAttachmentActions}
                canSetAssistantEdit={canSetAssistantEdit !== false}
                onPatch={(patch) => patchLayer(layer.id, patch)}
                onReplace={(next) => replaceLayer(layer.id, next)}
                onRemove={() => removeLayer(layer.id)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------

interface LayerCardProps {
  layer: DataLayerSublayer;
  /** Layers with a geometry type: potential parents for a table. */
  spatialLayers: DataLayerSublayer[];
  /** Whether the card starts expanded. Parent picks this so a long
   *  list of layers doesn't blow the page out by default. */
  initialOpen: boolean;
  /** Increment to force-collapse the card from the parent. */
  collapseSignal: number;
  /** Increment to force-expand the card from the parent. */
  expandSignal: number;
  /** Attachments already stored on this layer. */
  attachmentCount: number;
  renderAttachmentActions: Props['renderAttachmentActions'];
  canSetAssistantEdit: boolean;
  onPatch: (patch: Partial<DataLayerSublayer>) => void;
  onReplace: (next: DataLayerSublayer) => void;
  onRemove: () => void;
}

function LayerCard({
  layer,
  spatialLayers,
  initialOpen,
  collapseSignal,
  expandSignal,
  attachmentCount,
  renderAttachmentActions,
  canSetAssistantEdit,
  onPatch,
  onReplace,
  onRemove,
}: LayerCardProps) {
  const t = useT();
  const [open, setOpen] = useState(initialOpen);
  // Honor global "Collapse all" / "Expand all" commands from the
  // layers list header. Each signal is a numeric counter the parent
  // bumps; we key a one-shot effect off the value change so state
  // resets don't fight the user's manual toggles on subsequent renders.
  useEffect(() => {
    if (collapseSignal > 0) setOpen(false);
  }, [collapseSignal]);
  useEffect(() => {
    if (expandSignal > 0) setOpen(true);
  }, [expandSignal]);
  const geometryOptions = useMemo(
    () => [
      { value: 'point' as const, label: t('layerBuilder.geomPoint'), Icon: Circle, short: t('layerBuilder.geomPointShort') },
      { value: 'line' as const, label: t('layerBuilder.geomLine'), Icon: Spline, short: t('layerBuilder.geomLineShort') },
      { value: 'polygon' as const, label: t('layerBuilder.geomPolygon'), Icon: Square, short: t('layerBuilder.geomPolygonShort') },
      { value: null, label: t('layerBuilder.geomTable'), Icon: Table2, short: t('layerBuilder.geomTableShort') },
    ],
    [t],
  );
  const geom = geometryOptions.find((g) => g.value === layer.geometryType);
  const Icon = geom?.Icon ?? Circle;

  // Signals for pushing collapse commands into FieldRow children
  // without lifting their individual open/closed state up here.
  const [fieldCollapseSignal, setFieldCollapseSignal] = useState(0);
  // Index of the most-recently-added field, for auto-focusing its name
  // input so the user can see: and start typing: the new row
  // immediately rather than hunting for it below expanded settings.
  const [focusIndex, setFocusIndex] = useState<number | null>(null);

  const setField = (index: number, patch: Partial<FeatureField>) => {
    const next = layer.fields.map((f, i) => (i === index ? { ...f, ...patch } : f));
    onPatch({ fields: next });
  };
  // setField merges, so it cannot remove a key: the old value comes
  // straight back from the spread. Removing a pick list or the last
  // storage constraint goes through this instead.
  const replaceField = (index: number, nextField: FeatureField) => {
    onPatch({
      fields: layer.fields.map((f, i) => (i === index ? nextField : f)),
    });
  };
  // Row keys that follow their field through removals, so an open
  // settings pane does not jump to the neighbouring field.
  const fieldKeysRef = useRef(new StableKeys());
  const addField = () => {
    // Collapse existing rows as we append so the new blank row isn't
    // buried under hundreds of pixels of pick-list editor.
    setFieldCollapseSignal((v) => v + 1);
    setFocusIndex(layer.fields.length);
    onPatch({ fields: [...layer.fields, newField()] });
  };
  const removeField = (index: number) => {
    fieldKeysRef.current.remove(index);
    onPatch({ fields: layer.fields.filter((_, i) => i !== index) });
  };

  return (
    <div className="rounded-md border border-border bg-surface-0">
      {/* Header row: icon, label, type-badge, remove, expand chevron.
          Chevron sits on the right edge to match the Schema and
          Version History accordion blocks elsewhere on the detail
          page; #116 was about both inconsistent placement (was on
          the left) and the visual cost of having every layer
          expanded by default on a multi-layer service. The trash
          button stays adjacent to the chevron so destructive +
          structural row controls cluster together. */}
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="flex h-6 w-6 items-center justify-center rounded bg-accent/10 text-accent">
          <Icon className="h-3.5 w-3.5" />
        </span>
        <input
          type="text"
          value={layer.label}
          onChange={(e) => {
            const nextLabel = e.target.value;
            onPatch({
              label: nextLabel,
              // Keep the slugified name in sync only if the user hasn't
              // manually overridden it (i.e. name matches prior slug).
              name:
                layer.name === slugify(layer.label)
                  ? slugify(nextLabel)
                  : layer.name,
            });
          }}
          placeholder={geom?.label ?? t('layerBuilder.layerPlaceholder')}
          className="h-8 min-w-0 flex-1 rounded border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
        />
        <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-muted">
          {geom?.short ?? t('layerBuilder.layerPlaceholder')}
        </span>
        <button
          type="button"
          onClick={onRemove}
          className="inline-flex h-7 w-7 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-danger"
          aria-label={t('layerBuilder.removeLayerAria')}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2"
          aria-label={open ? t('layerBuilder.collapseAria') : t('layerBuilder.expandAria')}
          aria-expanded={open}
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </button>
      </div>

      {open ? (
        <div className="space-y-4 border-t border-border px-3 py-3">
          {/* Machine name: shown as an advanced-ish detail below the display label. */}
          <div className="grid grid-cols-[auto_1fr] items-center gap-2 text-xs">
            <label
              htmlFor={`${layer.id}-name`}
              className="text-muted"
              title={t('layerBuilder.tableNameTitle')}
            >
              {t('layerBuilder.tableName')}
            </label>
            <input
              id={`${layer.id}-name`}
              type="text"
              value={layer.name}
              onChange={(e) =>
                onPatch({ name: typingIdentifier(e.target.value) })
              }
              onBlur={(e) => onPatch({ name: slugify(e.target.value) })}
              // An EXAMPLE, not the name of the convention. The
              // placeholder used to read "snake_case", which tells you
              // what shape the answer takes only if you already knew;
              // a tester read it as the literal value he was meant to
              // type. Showing one makes the rule obvious without
              // naming it.
              placeholder={t('layerBuilder.tableNameExample')}
              className="h-7 w-full rounded border border-border bg-surface-1 px-2 font-mono text-2xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
          </div>

          <FieldsTable
            fields={layer.fields}
            collapseSignal={fieldCollapseSignal}
            focusIndex={focusIndex}
            onFieldChange={setField}
            onFieldReplace={replaceField}
            fieldKeys={fieldKeysRef.current.for(layer.fields.length)}
            onFieldRemove={removeField}
            onFieldAdd={addField}
            onCollapseAll={() => setFieldCollapseSignal((v) => v + 1)}
          />

          <div className="flex flex-wrap items-center gap-4 text-xs text-ink-1">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={layer.editingEnabled}
                onChange={(e) =>
                  onPatch({ editingEnabled: e.target.checked })
                }
                className="h-3.5 w-3.5 rounded border-border"
              />
              <Pencil className="h-3.5 w-3.5 text-muted" />
              {t('layerBuilder.allowEditing')}
            </label>
            <label
              className="inline-flex cursor-pointer items-center gap-1.5"
              title={t('layerBuilder.attachmentsTitle')}
            >
              <input
                type="checkbox"
                checked={layer.attachmentsEnabled !== false}
                onChange={(e) =>
                  onPatch({ attachmentsEnabled: e.target.checked })
                }
                className="h-3.5 w-3.5 rounded border-border"
              />
              <Paperclip className="h-3.5 w-3.5 text-muted" />
              {t('layerBuilder.allowAttachments')}
            </label>
            {/* Layer-level row policy (#41). 'all-rows' (default)
                lets every editor see / edit every row. 'own-rows-only'
                tightens every share so editors only touch features
                they themselves created. Owner / admin always see
                everything. Per-share rowScope='own' can tighten this
                further but never loosen it. */}
            <label
              className="inline-flex cursor-pointer items-center gap-1.5"
              title={t('layerBuilder.editorScopeTitle')}
            >
              <span className="text-muted">{t('layerBuilder.editorScope')}</span>
              <select
                value={layer.editingPolicy ?? 'all-rows'}
                onChange={(e) =>
                  onPatch({
                    editingPolicy: e.target.value as
                      | 'all-rows'
                      | 'own-rows-only',
                  })
                }
                className="h-7 rounded-md border border-border bg-surface-1 px-2 text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
              >
                <option value="all-rows">{t('layerBuilder.allFeatures')}</option>
                <option value="own-rows-only">{t('layerBuilder.onlyOwn')}</option>
              </select>
            </label>
            {/* The owner's yes for connected AI assistants: they may plan edits of this
                layer, and the person who connected them approves each plan. Off by default. */}
            <label
              className="inline-flex cursor-pointer items-center gap-1.5"
              title={t('layerBuilder.assistantEditTitle')}
            >
              <input
                type="checkbox"
                checked={layer.assistantEdit === 'review'}
                disabled={!canSetAssistantEdit}
                onChange={(e) => onPatch({ assistantEdit: e.target.checked ? 'review' : 'off' })}
                className="h-3.5 w-3.5 rounded border-border"
              />
              {t('layerBuilder.assistantEdit')}
            </label>
          </div>

          {layer.attachmentsEnabled === false && attachmentCount > 0 ? (
            <p
              role="note"
              className="rounded-md border border-border bg-surface-1 px-2.5 py-1.5 text-2xs text-ink-1"
            >
              {t('layerBuilder.attachmentsKept', {
                count: attachmentCount.toLocaleString(),
              })}
            </p>
          ) : null}
          {layer.attachmentsEnabled === false && attachmentCount > 0
            ? renderAttachmentActions?.(layer)
            : null}

          {layer.geometryType !== null ? (
            <TileSettingsSection
              layer={layer}
              onPatch={onPatch}
              onReplace={onReplace}
            />
          ) : null}

          {layer.geometryType === null ? (
            <ParentLinkRow
              layer={layer}
              spatialLayers={spatialLayers}
              onPatch={onPatch}
              onReplace={onReplace}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------

interface FieldsTableProps {
  fields: FeatureField[];
  /** Bumped by the parent to force-collapse every row's settings
   *  pane. Mirrors the layer-level collapse signal. */
  collapseSignal: number;
  /** When set, the FieldRow at this index auto-focuses its name
   *  input after mount. Used to draw the eye to a freshly-added row. */
  focusIndex: number | null;
  onFieldChange: (index: number, patch: Partial<FeatureField>) => void;
  onFieldReplace: (index: number, next: FeatureField) => void;
  /** One stable React key per field, in field order. */
  fieldKeys: readonly string[];
  onFieldRemove: (index: number) => void;
  onFieldAdd: () => void;
  onCollapseAll: () => void;
}

function FieldsTable({
  fields,
  collapseSignal,
  focusIndex,
  onFieldChange,
  onFieldReplace,
  fieldKeys,
  onFieldRemove,
  onFieldAdd,
  onCollapseAll,
}: FieldsTableProps) {
  const t = useT();
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <p className="text-2xs font-medium uppercase tracking-wide text-muted">
          {t('layerBuilder.fieldsHeading')}{' '}
          {fields.length > 0 ? <span className="text-muted">({fields.length})</span> : null}
        </p>
        <div className="flex items-center gap-1">
          {fields.length > 1 ? (
            <button
              type="button"
              onClick={onCollapseAll}
              className="inline-flex h-6 items-center gap-1 rounded border border-border bg-surface-1 px-1.5 text-2xs text-muted hover:bg-surface-2 hover:text-ink-1"
              title={t('layerBuilder.collapseFieldsTitle')}
            >
              <ChevronUp className="h-3 w-3" />
              {t('layerBuilder.collapseFields')}
            </button>
          ) : null}
          <button
            type="button"
            onClick={onFieldAdd}
            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-surface-1 px-1.5 text-2xs text-ink-1 hover:bg-surface-2"
          >
            <Plus className="h-3 w-3" />
            {t('layerBuilder.addField')}
          </button>
        </div>
      </div>
      {fields.length === 0 ? (
        <p className="rounded border border-dashed border-border bg-surface-1 px-2 py-3 text-center text-2xs text-muted">
          {t('layerBuilder.noFieldsYet')}
        </p>
      ) : (
        <div className="overflow-hidden rounded border border-border">
          <table className="w-full text-xs">
            <thead className="bg-surface-2 text-muted">
              <tr>
                <th className="px-2 py-1.5 text-left font-medium">
                  <GripVertical className="inline h-3 w-3" />
                </th>
                <th className="px-2 py-1.5 text-left font-medium">{t('layerBuilder.colName')}</th>
                <th className="px-2 py-1.5 text-left font-medium">{t('layerBuilder.colType')}</th>
                <th className="px-2 py-1.5 text-left font-medium">{t('layerBuilder.colLabel')}</th>
                <th className="px-2 py-1.5 text-center font-medium">{t('layerBuilder.colRequired')}</th>
                <th className="px-2 py-1.5 text-center font-medium">
                  <span title={t('layerBuilder.colValuesTitle')}>{t('layerBuilder.colValues')}</span>
                </th>
                <th className="px-2 py-1.5"></th>
              </tr>
            </thead>
            <tbody>
              {fields.map((f, i) => (
                <FieldRow
                  key={fieldKeys[i] ?? i}
                  field={f}
                  collapseSignal={collapseSignal}
                  autoFocus={focusIndex === i}
                  onChange={(patch) => onFieldChange(i, patch)}
                  onReplace={(next) => onFieldReplace(i, next)}
                  onRemove={() => onFieldRemove(i)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Second "Add field" trigger lives below the table so it's
          always visible even when several rows have their settings
          panel expanded: the top button can end up scrolled off
          with a dense layer. */}
      {fields.length > 0 ? (
        <button
          type="button"
          onClick={onFieldAdd}
          className="mt-2 inline-flex h-7 w-full items-center justify-center gap-1 rounded border border-dashed border-border bg-surface-1 px-2 text-2xs font-medium text-muted hover:border-accent/40 hover:bg-accent/5 hover:text-ink-1"
        >
          <Plus className="h-3 w-3" />
          {t('layerBuilder.addAnotherField')}
        </button>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------

interface FieldRowProps {
  field: FeatureField;
  /** Parent-driven collapse counter: bumps force-close the settings
   *  pane. Auto-bumped when a new field is added so the page doesn't
   *  lengthen indefinitely, and manually bumped by "Collapse all". */
  collapseSignal: number;
  /** When true, auto-focus the name input once after mount. */
  autoFocus: boolean;
  onChange: (patch: Partial<FeatureField>) => void;
  /** Swap in a whole field. Needed to remove a key, which a merged
   *  patch cannot do. */
  onReplace: (next: FeatureField) => void;
  onRemove: () => void;
}

/**
 * Single field row. Renders the header inputs (name/type/label/required)
 * and a collapsible pick-list editor below. A field-level "domain" is
 * Esri-terminology for a coded-value constraint; we keep the same model
 * so imports from ArcGIS-land carry over cleanly.
 *
 * Boolean and date fields don't get a pick list (booleans are already
 * binary; dates rarely benefit from a fixed list). The toggle button
 * is disabled in those cases.
 */
function FieldRow({
  field,
  collapseSignal,
  autoFocus,
  onChange,
  onReplace,
  onRemove,
}: FieldRowProps) {
  const t = useT();
  const fieldTypeOptions = useMemo(
    () => [
      { value: 'string' as const, label: t('layerBuilder.fieldTypeText') },
      { value: 'number' as const, label: t('layerBuilder.fieldTypeNumber') },
      { value: 'boolean' as const, label: t('layerBuilder.fieldTypeYesNo') },
      { value: 'date' as const, label: t('layerBuilder.fieldTypeDate') },
      { value: 'multi_select' as const, label: t('layerBuilder.fieldTypeMultiSelect') },
    ],
    [t],
  );
  const [expanded, setExpanded] = useState(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  // Collapse on parent signal. First render (signal === 0) is a no-op
  // so existing rows don't flicker closed on mount.
  useEffect(() => {
    if (collapseSignal > 0) setExpanded(false);
  }, [collapseSignal]);

  // One-shot auto-focus for freshly-added rows so the user's eye
  // lands on the new field and their next keystroke starts typing
  // the name.
  useEffect(() => {
    if (autoFocus && nameInputRef.current) {
      nameInputRef.current.focus();
      nameInputRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    // Only react to autoFocus going true once on mount / add.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const hasDomain =
    field.domain !== undefined &&
    (field.domain.type === 'coded-value' ||
      field.domain.type === 'coded-value-ref');
  const isRefDomain =
    field.domain !== undefined && field.domain.type === 'coded-value-ref';
  // multi_select REQUIRES a domain (the array's codes have to come from
  // somewhere). string and number can optionally carry one; boolean and
  // date never do. The wizard's type-switch handler seeds a blank
  // coded-value list when the user picks multi_select so the domain
  // editor shows immediately.
  const canHaveDomain =
    field.type === 'string' ||
    field.type === 'number' ||
    field.type === 'multi_select';
  // "Advanced" constraints apply to strings (maxLength) and numbers
  // (integer/decimal + precision/scale). Boolean, date, and
  // multi_select get nothing to configure at the storage level.
  const canHaveConstraints =
    field.type === 'string' || field.type === 'number' || field.type === 'date';
  const hasConstraints = field.storage !== undefined && (
    field.storage.maxLength !== undefined ||
    field.storage.numberKind !== undefined ||
    field.storage.precision !== undefined ||
    field.storage.scale !== undefined ||
    field.storage.withTime === true
  ) || field.display !== undefined;
  const anySettings = canHaveDomain || canHaveConstraints;

  function enableDomain() {
    // Seed with a single blank row so the user has something to type into.
    const seed: FieldDomain = {
      type: 'coded-value',
      values: [{ code: field.type === 'number' ? 0 : '', label: '' }],
    };
    onChange({ domain: seed });
    setExpanded(true);
  }

  function disableDomain() {
    // exactOptionalPropertyTypes: drop the key entirely rather than set undefined.
    const { domain: _d, ...rest } = field;
    void _d;
    onReplace(rest);
    setExpanded(false);
  }

  return (
    <>
      <tr className="border-t border-border">
        <td className="px-2 py-1 text-muted">
          <GripVertical className="h-3 w-3" />
        </td>
        <td className="px-1 py-1">
          <input
            ref={nameInputRef}
            type="text"
            value={field.name}
            onChange={(e) => onChange({ name: typingIdentifier(e.target.value) })}
            onBlur={(e) => onChange({ name: finalIdentifier(e.target.value) })}
            placeholder={t('layerBuilder.fieldNamePlaceholder')}
            className="h-7 w-full rounded border border-border bg-surface-1 px-1.5 font-mono text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
          />
        </td>
        <td className="px-1 py-1">
          <select
            value={field.type}
            onChange={(e) => {
              const nextType = e.target.value as FeatureFieldType;
              // Switching to a type that can't hold a domain drops it
              // rather than leaving stale coded values behind.
              if (
                (nextType === 'boolean' || nextType === 'date') &&
                field.domain
              ) {
                const { domain: _d, ...rest } = field;
                void _d;
                onReplace({ ...rest, type: nextType });
                return;
              }
              // Switching TO multi_select with no existing domain seeds a
              // blank coded-value list so the user immediately sees the
              // domain editor and is nudged to pick a pick list. Without
              // this they'd land on a multi_select with no codes, which
              // is a useless field.
              if (nextType === 'multi_select' && !field.domain) {
                onChange({
                  type: nextType,
                  domain: {
                    type: 'coded-value',
                    values: [{ code: '', label: '' }],
                  },
                });
                return;
              }
              onChange({ type: nextType });
            }}
            className="h-7 w-full rounded border border-border bg-surface-1 px-1 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
          >
            {fieldTypeOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </td>
        <td className="px-1 py-1">
          <input
            type="text"
            value={field.label}
            onChange={(e) => onChange({ label: e.target.value })}
            placeholder={field.name || t('layerBuilder.displayLabelPlaceholder')}
            className="h-7 w-full rounded border border-border bg-surface-1 px-1.5 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
          />
        </td>
        <td className="px-2 py-1 text-center">
          <input
            type="checkbox"
            checked={!field.nullable}
            onChange={(e) => onChange({ nullable: !e.target.checked })}
            className="h-3.5 w-3.5 rounded border-border"
            aria-label={t('layerBuilder.requiredAria')}
          />
        </td>
        <td className="px-1 py-1 text-center">
          {/* Generic settings expander: holds the pick-list editor AND
              advanced constraints (maxLength, number kind, precision).
              Active state is shown when the field has either a domain
              or any non-default storage hint so authors can tell at a
              glance which rows carry extra configuration. */}
          {anySettings ? (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className={`inline-flex h-6 items-center gap-1 rounded border px-1.5 text-2xs font-medium ${
                hasDomain || hasConstraints
                  ? 'border-accent/40 bg-accent/10 text-accent hover:bg-accent/15'
                  : 'border-border bg-surface-1 text-muted hover:bg-surface-2 hover:text-ink-1'
              }`}
              title={
                hasDomain || hasConstraints
                  ? t('layerBuilder.editFieldSettings')
                  : t('layerBuilder.addPickListOrConstraints')
              }
              aria-expanded={expanded}
            >
              {hasDomain ? (
                <>
                  <List className="h-3 w-3" />
                  {isRefDomain
                    ? t('layerBuilder.domainRefBadge')
                    : (field.domain as { values: unknown[] }).values.length}
                </>
              ) : hasConstraints ? (
                <>
                  <List className="h-3 w-3" />
                  {t('layerBuilder.domainSetBadge')}
                </>
              ) : (
                <>
                  <Plus className="h-3 w-3" />
                  {t('layerBuilder.domainSettingsBadge')}
                </>
              )}
            </button>
          ) : (
            <span
              className="text-2xs text-muted"
              title={t('layerBuilder.settingsTitle')}
            >
             
            </span>
          )}
        </td>
        <td className="px-1 py-1">
          <button
            type="button"
            onClick={onRemove}
            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-danger"
            aria-label={t('layerBuilder.removeFieldAria')}
          >
            <Minus className="h-3 w-3" />
          </button>
        </td>
      </tr>
      {expanded && anySettings ? (
        <tr className="border-t border-border bg-surface-1">
          <td colSpan={7} className="space-y-4 px-3 py-3">
            {canHaveDomain ? (
              hasDomain ? (
                <DomainEditor
                  field={field}
                  onChange={onChange}
                  onDisable={disableDomain}
                />
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-dashed border-border bg-surface-0 px-3 py-2">
                  <div>
                    <p className="text-2xs font-medium uppercase tracking-wide text-muted">
                      {t('layerBuilder.pickListHeading')}
                    </p>
                    <p className="text-2xs text-muted">
                      {t('layerBuilder.pickListIntro')}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={enableDomain}
                      className="inline-flex h-7 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2"
                    >
                      <Plus className="h-3 w-3" />
                      {t('layerBuilder.addInline')}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onChange({
                          domain: { type: 'coded-value-ref', pickListItemId: '' },
                        })
                      }
                      className="inline-flex h-7 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2"
                    >
                      <List className="h-3 w-3" />
                      {t('layerBuilder.useSharedList')}
                    </button>
                  </div>
                </div>
              )
            ) : null}

            {canHaveConstraints ? (
              <ConstraintsEditor
                field={field}
                onChange={onChange}
                onReplace={onReplace}
              />
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------

interface ConstraintsEditorProps {
  field: FeatureField;
  onChange: (patch: Partial<FeatureField>) => void;
  onReplace: (next: FeatureField) => void;
}

/**
 * Advanced storage hints for a field. Optional: authors who don't
 * care can ignore them and PostgreSQL's defaults (TEXT, NUMERIC) will
 * carry everything. Shown only for string and number fields since
 * boolean and date have nothing to configure.
 *
 * Under the hood this writes to `field.storage`. When every knob is
 * cleared we remove the whole `storage` object so the saved blob
 * stays tidy.
 */
function ConstraintsEditor({
  field,
  onChange,
  onReplace,
}: ConstraintsEditorProps) {
  const t = useT();
  const storage = field.storage ?? {};

  // Accept undefined values here explicitly: callers pass `undefined`
  // to mean "clear this key", and exactOptionalPropertyTypes would
  // otherwise reject that on the stricter FeatureFieldStorage shape.
  function patchStorage(
    patch: Partial<Record<keyof FeatureFieldStorage, unknown>>,
  ) {
    const merged: FeatureFieldStorage = { ...storage };
    for (const [k, v] of Object.entries(patch) as Array<
      [keyof FeatureFieldStorage, unknown]
    >) {
      if (
        v === undefined ||
        v === '' ||
        (typeof v === 'number' && Number.isNaN(v))
      ) {
        delete (merged as Record<string, unknown>)[k];
      } else {
        (merged as Record<string, unknown>)[k] = v;
      }
    }
    if (Object.keys(merged).length === 0) {
      const { storage: _s, ...rest } = field;
      void _s;
      onReplace(rest);
    } else {
      onChange({ storage: merged });
    }
  }

  function patchDisplay(patch: { decimals?: number | undefined; grouping?: boolean | undefined }) {
    const merged: FeatureFieldDisplay = { ...(field.display ?? {}) };
    if ('decimals' in patch) {
      if (patch.decimals === undefined || Number.isNaN(patch.decimals)) delete merged.decimals;
      else merged.decimals = Math.min(10, Math.max(0, Math.floor(patch.decimals)));
    }
    if ('grouping' in patch) {
      if (patch.grouping === true) merged.grouping = true;
      else delete merged.grouping;
    }
    if (Object.keys(merged).length === 0) {
      const { display: _d, ...rest } = field;
      void _d;
      onReplace(rest);
    } else {
      onChange({ display: merged });
    }
  }

  return (
    <div className="rounded border border-border bg-surface-0 p-3">
      <p className="mb-2 text-2xs font-medium uppercase tracking-wide text-muted">
        {t('layerBuilder.constraintsHeading')}
      </p>

      {field.type === 'string' ? (
        <div className="grid grid-cols-[1fr_auto] items-center gap-3 text-xs">
          <label
            htmlFor={`${field.name || 'fld'}-maxlen`}
            className="text-ink-1"
          >
            {t('layerBuilder.maxLengthLabel')}
            <span className="ml-1 text-2xs text-muted">
              {t('layerBuilder.maxLengthHint')}
            </span>
          </label>
          <input
            id={`${field.name || 'fld'}-maxlen`}
            type="number"
            min={1}
            max={10_000}
            value={storage.maxLength ?? ''}
            onChange={(e) => {
              const raw = e.target.value;
              const n = raw === '' ? undefined : Number(raw);
              patchStorage({ maxLength: n });
            }}
            placeholder={t('layerBuilder.placeholderNone')}
            className="h-7 w-24 rounded border border-border bg-surface-1 px-1.5 text-right font-mono text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
          />
        </div>
      ) : null}

      {field.type === 'date' ? (
        <label className="flex items-center gap-2 text-xs text-ink-1">
          <input
            type="checkbox"
            checked={storage.withTime === true}
            onChange={(e) => patchStorage({ withTime: e.target.checked ? true : undefined })}
            className="h-3.5 w-3.5 rounded border-border"
          />
          {t('layerBuilder.withTimeLabel')}
          <span className="text-2xs text-muted">{t('layerBuilder.withTimeHint')}</span>
        </label>
      ) : null}

      {field.type === 'number' ? (
        <div className="space-y-2 text-xs">
          <div className="grid grid-cols-[1fr_auto] items-center gap-3">
            <label className="text-ink-1">
              {t('layerBuilder.numberKindLabel')}
              <span className="ml-1 text-2xs text-muted">
                {t('layerBuilder.numberKindHint')}
              </span>
            </label>
            <select
              value={storage.numberKind ?? 'decimal'}
              onChange={(e) =>
                patchStorage({
                  numberKind: e.target.value as 'integer' | 'decimal',
                })
              }
              className="h-7 rounded border border-border bg-surface-1 px-1 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
            >
              <option value="decimal">{t('layerBuilder.numberKindDecimal')}</option>
              <option value="integer">{t('layerBuilder.numberKindInteger')}</option>
            </select>
          </div>
          {(storage.numberKind ?? 'decimal') === 'decimal' ? (
            <>
              <div className="grid grid-cols-[1fr_auto] items-center gap-3">
                <label
                  htmlFor={`${field.name || 'fld'}-prec`}
                  className="text-ink-1"
                >
                  {t('layerBuilder.precisionLabel')}
                  <span className="ml-1 text-2xs text-muted">
                    {t('layerBuilder.precisionHint')}
                  </span>
                </label>
                <input
                  id={`${field.name || 'fld'}-prec`}
                  type="number"
                  min={1}
                  max={38}
                  value={storage.precision ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value;
                    patchStorage({
                      precision: raw === '' ? undefined : Number(raw),
                    });
                  }}
                  placeholder={t('layerBuilder.placeholderAuto')}
                  className="h-7 w-24 rounded border border-border bg-surface-1 px-1.5 text-right font-mono text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
                />
              </div>
              <div className="grid grid-cols-[1fr_auto] items-center gap-3">
                <label
                  htmlFor={`${field.name || 'fld'}-scale`}
                  className="text-ink-1"
                >
                  {t('layerBuilder.scaleLabel')}
                  <span className="ml-1 text-2xs text-muted">
                    {t('layerBuilder.scaleHint')}
                  </span>
                </label>
                <input
                  id={`${field.name || 'fld'}-scale`}
                  type="number"
                  min={0}
                  max={38}
                  value={storage.scale ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value;
                    patchStorage({
                      scale: raw === '' ? undefined : Number(raw),
                    });
                  }}
                  placeholder={t('layerBuilder.placeholderAuto')}
                  className="h-7 w-24 rounded border border-border bg-surface-1 px-1.5 text-right font-mono text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
                />
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {field.type === 'number' ? (
        <div className="space-y-2 text-xs">
          <div className="grid grid-cols-[1fr_auto] items-center gap-3">
            <label htmlFor={`${field.name || 'fld'}-disp-dec`} className="text-ink-1">
              {t('layerBuilder.displayDecimalsLabel')}
              <span className="ml-1 text-2xs text-muted">{t('layerBuilder.displayDecimalsHint')}</span>
            </label>
            <input
              id={`${field.name || 'fld'}-disp-dec`}
              type="number"
              min={0}
              max={10}
              value={field.display?.decimals ?? ''}
              onChange={(e) => patchDisplay({ decimals: e.target.value === '' ? undefined : Number(e.target.value) })}
              placeholder={t('layerBuilder.placeholderAuto')}
              className="h-7 w-24 rounded border border-border bg-surface-1 px-1.5 text-right font-mono text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
            />
          </div>
          <label className="flex items-center gap-2 text-ink-1">
            <input
              type="checkbox"
              checked={field.display?.grouping === true}
              onChange={(e) => patchDisplay({ grouping: e.target.checked ? true : undefined })}
              className="h-3.5 w-3.5 rounded border-border"
            />
            {t('layerBuilder.displayGroupingLabel')}
            <span className="text-2xs text-muted">{t('layerBuilder.displayGroupingHint')}</span>
          </label>
        </div>
      ) : null}

      <p className="mt-2 text-2xs text-muted">
        {t('layerBuilder.constraintsFootnote')}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------

interface DomainEditorProps {
  field: FeatureField;
  onChange: (patch: Partial<FeatureField>) => void;
  onDisable: () => void;
}

/**
 * Dispatches to either the inline coded-value editor or the shared
 * pick-list picker based on the current domain variant. Offers a
 * toggle so authors can switch between the two without losing state
 * that doesn't overlap: switching from inline → shared just drops
 * the inline values; switching the other way leaves the user with an
 * empty inline list to populate.
 */
function DomainEditor({ field, onChange, onDisable }: DomainEditorProps) {
  const t = useT();
  const domain = field.domain;
  if (!domain) return null;

  function setValues(next: Array<{ code: string | number; label: string }>) {
    onChange({ domain: { type: 'coded-value', values: next } });
  }

  function switchToRef() {
    onChange({ domain: { type: 'coded-value-ref', pickListItemId: '' } });
  }
  function switchToInline() {
    onChange({
      domain: {
        type: 'coded-value',
        values: [{ code: field.type === 'number' ? 0 : '', label: '' }],
      },
    });
  }

  // Both sub-editors call this to swap the field over to a freshly-
  // created shared pick list without a round-trip through the detail
  // page. The "use this field's label as the default title" hint is
  // why we thread `field` through the DomainEditor.
  function usePickListItemId(id: string) {
    onChange({ domain: { type: 'coded-value-ref', pickListItemId: id } });
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-2xs font-medium uppercase tracking-wide text-muted">
          {t('layerBuilder.pickListSource')}
        </p>
        <div className="inline-flex rounded border border-border bg-surface-1 p-0.5 text-2xs">
          <button
            type="button"
            onClick={switchToInline}
            className={`px-2 py-0.5 rounded ${
              domain.type === 'coded-value'
                ? 'bg-accent text-accent-foreground'
                : 'text-muted hover:text-ink-1'
            }`}
          >
            {t('layerBuilder.sourceInline')}
          </button>
          <button
            type="button"
            onClick={switchToRef}
            className={`px-2 py-0.5 rounded ${
              domain.type === 'coded-value-ref'
                ? 'bg-accent text-accent-foreground'
                : 'text-muted hover:text-ink-1'
            }`}
          >
            {t('layerBuilder.sourceSharedList')}
          </button>
        </div>
      </div>

      {domain.type === 'coded-value' ? (
        <CodedValueEditor
          fieldType={field.type}
          values={domain.values}
          fieldLabel={field.label || field.name}
          onChange={setValues}
          onDisable={onDisable}
          onPromoteToShared={usePickListItemId}
        />
      ) : domain.type === 'coded-value-ref' ? (
        <SharedPickListRefEditor
          pickListItemId={domain.pickListItemId}
          fieldLabel={field.label || field.name}
          onChange={usePickListItemId}
          onDisable={onDisable}
        />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------

interface SharedPickListRefEditorProps {
  pickListItemId: string;
  fieldLabel: string;
  onChange: (id: string) => void;
  onDisable: () => void;
}

/**
 * Picker + preview for a coded-value-ref domain. Fetches the caller's
 * visible pick_list items from /api/portal/items?type=pick_list and
 * lets them pick one. Also shows a lightweight preview of the selected
 * list's first few entries so authors can sanity-check the choice.
 *
 * Includes an in-context "Create new" button that opens a modal to
 * stand up a brand-new shared pick list without leaving the builder.
 * The new list is auto-selected so the user's flow continues without
 * a detour to /items.
 */
function SharedPickListRefEditor({
  pickListItemId,
  fieldLabel,
  onChange,
  onDisable,
}: SharedPickListRefEditorProps) {
  const t = useT();
  const [lists, setLists] = useState<
    Array<{ id: string; title: string; description?: string | null }>
  >([]);
  const [preview, setPreview] = useState<
    Array<{ code: string; label: string }> | null
  >(null);
  const [loading, setLoading] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);

  // Load the visible pick_list items once.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch('/api/portal/items?type=pick_list')
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: Array<{ id: string; title: string; description?: string }>) => {
        if (!cancelled) setLists(rows);
      })
      .catch(() => {
        /* leave list empty: user can still type an ID */
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Pull the selected pick list's entries for preview.
  useEffect(() => {
    if (!pickListItemId) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    fetch(`/api/portal/items/${pickListItemId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (item: null | {
          data?: { entries?: Array<{ code: string; label: string }> };
        }) => {
          if (cancelled) return;
          const entries = item?.data?.entries ?? [];
          setPreview(entries.slice(0, 6));
        },
      )
      .catch(() => {
        if (!cancelled) setPreview(null);
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pickListItemId]);

  return (
    <div className="rounded border border-border bg-surface-0 p-3">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-2xs font-medium uppercase tracking-wide text-muted">
          {t('layerBuilder.sharedPickListHeading')}
        </p>
        <button
          type="button"
          onClick={onDisable}
          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-2xs text-muted hover:bg-surface-2 hover:text-ink-1"
          title={t('layerBuilder.pickListRemoveTitle')}
        >
          <X className="h-3 w-3" />
          {t('layerBuilder.disableBtn')}
        </button>
      </div>

      <label className="block text-xs">
        <span className="mb-1 block uppercase tracking-wide text-muted">
          {t('layerBuilder.referenceLabel')}
        </span>
        <div className="flex items-center gap-1.5">
          <select
            value={pickListItemId}
            onChange={(e) => onChange(e.target.value)}
            className="h-8 flex-1 rounded border border-border bg-surface-1 px-1.5 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
            disabled={loading}
          >
            <option value="">
              {loading
                ? t('layerBuilder.pickListLoading')
                : lists.length === 0
                  ? t('layerBuilder.pickListEmpty')
                  : t('layerBuilder.pickListSelect')}
            </option>
            {lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex h-8 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2"
            title={t('layerBuilder.pickListCreateTitle')}
          >
            <Plus className="h-3 w-3" />
            {t('layerBuilder.newPickListBtn')}
          </button>
        </div>
      </label>

      {createOpen ? (
        <CreateSharedPickListDialog
          defaultTitle={suggestedPickListTitle(fieldLabel, t)}
          onClose={() => setCreateOpen(false)}
          onCreated={(newId, newTitle) => {
            // Add to the local cache so the select shows it without a
            // full refetch, and auto-select it.
            setLists((prev) => [{ id: newId, title: newTitle }, ...prev]);
            onChange(newId);
            setCreateOpen(false);
          }}
        />
      ) : null}

      {pickListItemId ? (
        <div className="mt-2 rounded border border-border bg-surface-1 p-2 text-2xs">
          <p className="mb-1 uppercase tracking-wide text-muted">{t('layerBuilder.previewHeading')}</p>
          {previewLoading ? (
            <p className="text-muted">{t('layerBuilder.loadingEntries')}</p>
          ) : preview && preview.length > 0 ? (
            <ul className="space-y-0.5">
              {preview.map((e) => (
                <li key={e.code} className="flex items-center gap-2">
                  <code className="rounded bg-surface-2 px-1 font-mono">
                    {e.code}
                  </code>
                  <span className="text-ink-1">{e.label}</span>
                </li>
              ))}
              <li className="pt-1 text-muted">
                {t('layerBuilder.previewTruncated', { count: preview.length })}
              </li>
            </ul>
          ) : (
            <p className="text-muted">
              {t('layerBuilder.previewEmpty')}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------

interface CodedValueEditorProps {
  fieldType: FeatureFieldType;
  values: Array<{ code: string | number; label: string }>;
  fieldLabel: string;
  onChange: (values: Array<{ code: string | number; label: string }>) => void;
  onDisable: () => void;
  /**
   * Fires after the user promotes the current inline values into a new
   * shared pick list: hands the new pick_list item id back so the
   * field can switch its domain over to `coded-value-ref`.
   */
  onPromoteToShared: (newItemId: string) => void;
}

/**
 * Inline editor for a coded-value domain. Two columns per row (code +
 * label) with an add / delete affordance per row and a "turn off" link
 * that removes the domain from the field entirely.
 */
function CodedValueEditor({
  fieldType,
  values,
  fieldLabel,
  onChange,
  onDisable,
  onPromoteToShared,
}: CodedValueEditorProps) {
  const t = useT();
  const [promoteOpen, setPromoteOpen] = useState(false);
  function patch(index: number, patchObj: Partial<{ code: string | number; label: string }>) {
    const next = values.map((v, i) => (i === index ? { ...v, ...patchObj } : v));
    onChange(next);
  }
  function add() {
    onChange([...values, { code: fieldType === 'number' ? 0 : '', label: '' }]);
  }
  function removeAt(index: number) {
    const next = values.filter((_, i) => i !== index);
    // If the last row was deleted, keep one empty row so the UI stays
    // usable rather than collapsing to a "no values" state that the
    // user then has to re-enable.
    onChange(
      next.length === 0
        ? [{ code: fieldType === 'number' ? 0 : '', label: '' }]
        : next,
    );
  }

  // "Promotable" means: the user has at least one complete entry
  // we can copy into a new shared list. Empty or partial rows are
  // filtered out so the new list starts clean.
  const promotable = values.filter(
    (v) =>
      String(v.code ?? '').trim().length > 0 &&
      String(v.label ?? '').trim().length > 0,
  );

  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <p className="text-2xs font-medium uppercase tracking-wide text-muted">
          {t('layerBuilder.allowedValues')}
        </p>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setPromoteOpen(true)}
            disabled={promotable.length === 0}
            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-surface-1 px-1.5 text-2xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
            title={
              promotable.length === 0
                ? t('layerBuilder.promoteNeedRow')
                : t('layerBuilder.promoteTitle')
            }
          >
            <ListChecks className="h-3 w-3" />
            {t('layerBuilder.saveAsSharedList')}
          </button>
          <button
            type="button"
            onClick={onDisable}
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-2xs text-muted hover:bg-surface-2 hover:text-ink-1"
            title={t('layerBuilder.pickListRemoveTitle')}
          >
            <X className="h-3 w-3" />
            {t('layerBuilder.disablePickList')}
          </button>
        </div>
      </div>

      {promoteOpen ? (
        <CreateSharedPickListDialog
          defaultTitle={suggestedPickListTitle(fieldLabel, t)}
          seedEntries={promotable.map((v) => ({
            code: String(v.code),
            label: v.label,
          }))}
          onClose={() => setPromoteOpen(false)}
          onCreated={(newId) => {
            setPromoteOpen(false);
            onPromoteToShared(newId);
          }}
        />
      ) : null}
      <div className="overflow-hidden rounded border border-border">
        <table className="w-full text-xs">
          <thead className="bg-surface-2 text-muted">
            <tr>
              <th className="w-[40%] px-2 py-1 text-left font-medium">
                {t('layerBuilder.colCode')}
                <span
                  className="ml-1 text-2xs uppercase text-muted"
                  title={t('layerBuilder.codeTitle')}
                >
                  {t('layerBuilder.colCodeStored')}
                </span>
              </th>
              <th className="w-[55%] px-2 py-1 text-left font-medium">
                {t('layerBuilder.colLabel')}
                <span
                  className="ml-1 text-2xs uppercase text-muted"
                  title={t('layerBuilder.labelTitle')}
                >
                  {t('layerBuilder.colLabelShown')}
                </span>
              </th>
              <th className="px-1 py-1"></th>
            </tr>
          </thead>
          <tbody>
            {values.map((v, i) => (
              <tr key={i} className="border-t border-border">
                <td className="px-1 py-1">
                  <input
                    type={fieldType === 'number' ? 'number' : 'text'}
                    value={String(v.code)}
                    onChange={(e) => {
                      const raw = e.target.value;
                      const code =
                        fieldType === 'number'
                          ? raw === ''
                            ? 0
                            : Number(raw)
                          : raw;
                      patch(i, { code });
                    }}
                    placeholder={fieldType === 'number' ? '0' : t('layerBuilder.codePlaceholder')}
                    className="h-7 w-full rounded border border-border bg-surface-1 px-1.5 font-mono text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
                  />
                </td>
                <td className="px-1 py-1">
                  <input
                    type="text"
                    value={v.label}
                    onChange={(e) => patch(i, { label: e.target.value })}
                    placeholder={t('layerBuilder.displayLabelPlaceholder')}
                    className="h-7 w-full rounded border border-border bg-surface-1 px-1.5 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
                  />
                </td>
                <td className="px-1 py-1 text-center">
                  <button
                    type="button"
                    onClick={() => removeAt(i)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-danger"
                    aria-label={t('layerBuilder.removeValueAria')}
                  >
                    <Minus className="h-3 w-3" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button
        type="button"
        onClick={add}
        className="mt-2 inline-flex h-6 items-center gap-1 rounded border border-border bg-surface-1 px-1.5 text-2xs text-ink-1 hover:bg-surface-2"
      >
        <Plus className="h-3 w-3" />
        {t('layerBuilder.addValue')}
      </button>
      <p className="mt-1 text-2xs text-muted">
        {t('layerBuilder.codeLabelFootnote')}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------

interface ParentLinkProps {
  layer: DataLayerSublayer;
  spatialLayers: DataLayerSublayer[];
  onPatch: (patch: Partial<DataLayerSublayer>) => void;
  onReplace: (next: DataLayerSublayer) => void;
}

/**
 * Row inside a table-type layer card that lets the user declare this
 * table as a child of one of the spatial layers in the same item. The
 * FK column gets a sensible default based on the parent's slug.
 */
function ParentLinkRow({
  layer,
  spatialLayers,
  onPatch,
  onReplace,
}: ParentLinkProps) {
  const t = useT();
  const parentOptions = spatialLayers;
  const defaultFkForParent = (parentId: string): string => {
    const p = parentOptions.find((l) => l.id === parentId);
    return p ? `${p.name}_global_id` : 'parent_global_id';
  };

  return (
    <div className="rounded border border-border bg-surface-1 p-2">
      <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted">
        {t('layerBuilder.relatedTo')}
      </p>
      <div className="grid grid-cols-[auto_1fr] items-center gap-2 text-xs">
        <label htmlFor={`${layer.id}-parent`} className="text-muted">
          {t('layerBuilder.parentLayerLabel')}
        </label>
        <select
          id={`${layer.id}-parent`}
          value={layer.parentLayerId ?? ''}
          onChange={(e) => {
            const v = e.target.value;
            if (!v) {
              // Clearing the parent: rebuild the layer without the
              // optional parent/fk props so exactOptionalPropertyTypes
              // stays happy. onReplace (not onPatch) is required here
              // so the omitted keys actually disappear instead of
              // merging back in from the previous layer.
              const {
                parentLayerId: _p,
                parentFkColumn: _fk,
                ...rest
              } = layer;
              void _p;
              void _fk;
              onReplace(rest);
              return;
            }
            // Auto-fill the FK column with a sensible default when the
            // user picks a parent for the first time. If they already
            // edited the column name, respect their value.
            onPatch({
              parentLayerId: v,
              parentFkColumn: layer.parentFkColumn || defaultFkForParent(v),
            });
          }}
          className="h-7 w-full rounded border border-border bg-surface-1 px-1 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
        >
          <option value="">{t('layerBuilder.parentNone')}</option>
          {parentOptions.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>

        {layer.parentLayerId ? (
          <>
            <label htmlFor={`${layer.id}-fk`} className="text-muted">
              {t('layerBuilder.fkColumnLabel')}
            </label>
            <input
              id={`${layer.id}-fk`}
              type="text"
              value={layer.parentFkColumn ?? ''}
              onChange={(e) =>
                onPatch({ parentFkColumn: typingIdentifier(e.target.value) })
              }
              onBlur={(e) =>
                onPatch({ parentFkColumn: finalIdentifier(e.target.value) })
              }
              placeholder={t('layerBuilder.fkColumnPlaceholder')}
              className="h-7 w-full rounded border border-border bg-surface-1 px-1.5 font-mono text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
            />
          </>
        ) : null}
      </div>
      {parentOptions.length === 0 ? (
        <p className="mt-1 text-2xs text-muted">
          {t('layerBuilder.addSpatialLayerFirst')}
        </p>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------

/**
 * Pending feature import surfaced to the parent wizard so it can fan
 * out per-layer ingest from a single staged file after Create item.
 * One entry per uploaded file (maybe several per wizard session if
 * the user imports more than one source); each entry lists the
 * layer ids that came from it plus the GDAL source-layer name we
 * need to pass at ingest time.
 */
export interface PendingFileImport {
  stagingId: string;
  fileName: string;
  layers: Array<{ layerId: string; sourceLayerName: string }>;
}

interface ImportPanelProps {
  onClose: () => void;
  onImport: (
    layers: DataLayerSublayer[],
    pending?: PendingFileImport,
  ) => void;
}

/**
 * Import panel: multi-format.
 *
 * GeoJSON, KML, KMZ, shapefile zip, GeoPackage, and File GDB are
 * posted to /ingest/stage. The server lists layers with GDAL. Create
 * item and Save schema then enqueue a feature import for each layer
 * from that staging, so the data layer is not an empty schema.
 */

interface ProbedLayer {
  name: string;
  geometryType: 'point' | 'line' | 'polygon' | null;
  fields: Array<{ name: string; type: FeatureFieldType }>;
  featureCount: number;
}

function ImportPanel({ onClose, onImport }: ImportPanelProps) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<UploadBusy | null>(null);
  const [dragOver, setDragOver] = useState(false);

  // Swallow drops that land anywhere else on the page while this
  // panel is open.
  //
  // The browser's default action for a dropped file is to navigate to
  // it, which throws away a half-filled wizard: title, description,
  // tags, visibility, every layer defined so far. A near miss on the
  // drop zone is the most likely way to trigger it, and it is the
  // moment the user has the most to lose. Nothing here handles the
  // file, it just declines to leave the page.
  useEffect(() => {
    const swallow = (e: DragEvent) => e.preventDefault();
    window.addEventListener('dragover', swallow);
    window.addEventListener('drop', swallow);
    return () => {
      window.removeEventListener('dragover', swallow);
      window.removeEventListener('drop', swallow);
    };
  }, []);
  // Live upload controller so the user can cancel a long upload
  // mid-flight. Aborting it also drops the server-side upload. The
  // ref is how the cancel path knows whether anything is in flight
  // (handles double-clicks on Cancel gracefully).
  const uploadAbortRef = useRef<AbortController | null>(null);
  // Closing the panel mid-upload cancels the upload, so it cannot
  // finish later and write layers into the builder behind the user.
  useEffect(
    () => () => {
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    },
    [],
  );
  function cancelUpload() {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    setBusy(null);
    setError(null);
  }

  async function handleFile(file: File) {
    setError(null);
    // Every spatial file, including GeoJSON, is staged on the server.
    // A browser-only GeoJSON parse used to write the schema and drop
    // the features, so the data layer existed but dashboards saw no
    // rows. The upload ends in a staging under /tmp/gg-staging/<id>/
    // and returns a stagingId plus the schema preview. Create item
    // and Save schema then enqueue the feature import so a large
    // archive only travels the wire once. Stagings expire after an
    // hour; if the user idles longer the import fails and they
    // re-upload.
    //
    // #573: the file goes straight to storage in parts
    // (lib/resumable-upload), so there is no proxy cap or request
    // timeout, and picking the same file again after a dropped
    // connection continues where it stopped. The bar fills as parts
    // arrive, then flips to "Reading on the server" while GDAL
    // probes the staged file.
    const controller = new AbortController();
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = controller;
    try {
      const out = await resumableUpload<{
        stagingId: string;
        driver: string;
        layers: ProbedLayer[];
      }>(
        file,
        (e) => {
          setBusy((prev) =>
            prev
              ? {
                  ...prev,
                  phase: e.phase,
                  bytesUploaded: e.bytesUploaded,
                  resuming: e.resumed === true,
                }
              : {
                  phase: e.phase,
                  fileName: file.name,
                  fileSize: file.size,
                  bytesUploaded: e.bytesUploaded,
                  resuming: e.resumed === true,
                },
          );
        },
        { signal: controller.signal },
      );
      // Auto-attach every detected layer instead of dropping the user
      // into a "pick which layers" picker. The picker was confusing
      // ("I clicked Import, why do I have another button to click?")
      // and almost everyone wanted everything in the file anyway. If
      // a user genuinely wants to drop a layer they can remove it
      // from the wizard list below before clicking Create item. Same
      // behaviour the single-layer branch has always had, extended to
      // multi-layer files.
      // Closed or cancelled while the probe answered: drop it.
      if (controller.signal.aborted) return;
      addProbedLayers(file.name, out.layers, undefined, out.stagingId);
    } catch (err) {
      // Cancellations come through here too; don't show "Probe failed"
      // in that case since the user explicitly aborted.
      if ((err as Error).name === 'AbortError') {
        // No-op; cancelUpload already cleared state.
      } else {
        setError(resumableUploadErrorText(err, t) || t('layerBuilder.probeFailed'));
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        setBusy(null);
        uploadAbortRef.current = null;
      }
    }
  }

  function addProbedLayers(
    fileName: string,
    layers: ProbedLayer[],
    pickName?: string,
    stagingId?: string,
  ) {
    const toAdd = pickName
      ? layers.filter((l) => l.name === pickName)
      : layers;
    // Build layers in tandem with their layerId<->sourceLayerName
    // mapping so the wizard can later fan out per-layer ingest from
    // the staging without losing track of which layer came from
    // which source name (matters for multi-layer GDBs where the
    // sourceLayer query parameter is required).
    const built: DataLayerSublayer[] = [];
    const pendingLayers: Array<{
      layerId: string;
      sourceLayerName: string;
    }> = [];
    for (const pl of toAdd) {
      const label = pl.name || fileName;
      const defaultLabel =
        pl.geometryType === null
          ? t('layerBuilder.newTable')
          : t('layerBuilder.newLayer', { geometry: pl.geometryType });
      const layer = newLayer(pl.geometryType, defaultLabel);
      layer.label = label;
      layer.name = slugify(label);
      layer.fields = pl.fields.map((f) => ({
        name: f.name,
        type: f.type,
        label: f.name,
        nullable: true,
      }));
      layer.featureCount = pl.featureCount;
      built.push(layer);
      if (stagingId) {
        pendingLayers.push({ layerId: layer.id, sourceLayerName: pl.name });
      }
    }
    if (stagingId && pendingLayers.length > 0) {
      onImport(built, { stagingId, fileName, layers: pendingLayers });
    } else {
      onImport(built);
    }
  }

  return (
    <div className="rounded-md border border-border bg-surface-0 p-3">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-xs font-medium text-ink-0">{t('layerBuilder.importPanelTitle')}</p>
        <button
          type="button"
          onClick={onClose}
          className="text-2xs text-muted hover:text-ink-1"
        >
          {t('common.close')}
        </button>
      </div>

      {busy ? (
        <UploadProgressPanel busy={busy} onCancel={cancelUpload} />
      ) : (
        <>
          {/* A real drop target. The copy here promised one for a long
              time while no onDrop handler existed anywhere in the
              component, and a native file input does not receive drops
              through its label, so dropping a file made the browser
              navigate to it and the half-filled wizard was gone. */}
          <label
            htmlFor="fs-builder-import"
            onDragOver={(e) => {
              // Both preventDefault calls are load bearing. Without
              // one on dragover the drop event never fires at all.
              e.preventDefault();
              if (!dragOver) setDragOver(true);
            }}
            onDragEnter={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={(e) => {
              // Fires when crossing onto a child too, so only clear
              // when the pointer has actually left the zone.
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOver(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void handleFile(f);
            }}
            className={`flex cursor-pointer flex-col items-center justify-center gap-1 rounded border border-dashed px-3 py-4 text-xs transition-colors ${
              dragOver
                ? 'border-accent bg-accent/10 text-ink-1'
                : 'border-border bg-surface-1 text-muted hover:bg-surface-2'
            }`}
          >
            <Upload className="h-4 w-4" />
            <span>
              {dragOver ? t('layerBuilder.dropToImport') : t('layerBuilder.dropHint')}
            </span>
            {/* Lead with what most people actually have. The list
                below used to open with format names, and a tester who
                had a spreadsheet did not recognise that "CSV / TSV
                with latitude and longitude columns" described it, so
                he skipped the feature. The full list still follows,
                because the people who do know their format need to
                see it supported. */}
            <span className="text-2xs">{t('layerBuilder.importUsual')}</span>
            <span className="text-2xs opacity-80">
              {t('layerBuilder.importAlso')}
            </span>
            <input
              id="fs-builder-import"
              type="file"
              accept=".csv,.tsv,.txt,.geojson,.json,.parquet,.geoparquet,.kml,.kmz,.gpkg,.zip,.gdb"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f);
                e.target.value = '';
              }}
            />
          </label>
          {/*
            The wizard attaches every detected layer. Creating the
            item, or saving the schema, enqueues the feature import
            from the same staged file.
          */}
          <p className="mt-2 text-2xs text-muted">
            {t('layerBuilder.importSchemaHint')}
          </p>
        </>
      )}

      {error ? (
        <p className="mt-2 text-2xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Default title seed for the "create shared pick list" dialog. Falls
 * back to a generic "Pick list" if the field doesn't have a usable
 * label yet. Keeps the wording neutral so the user naturally edits it
 * before saving rather than inheriting "Priority options" forever.
 */
function suggestedPickListTitle(
  fieldLabel: string,
  t: ReturnType<typeof useT>,
): string {
  const trimmed = (fieldLabel ?? '').trim();
  if (!trimmed) return t('layerBuilder.pickListDefault');
  return t('layerBuilder.pickListOptionsTitle', { label: trimmed });
}
