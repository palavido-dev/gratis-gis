// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CircleDashed,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Crosshair,
  Eye,
  EyeOff,
  Filter,
  Focus,
  Folder,
  FolderMinus,
  FolderPlus,
  GripVertical,
  Image as ImageIcon,
  MoreVertical,
  Mountain,
  MousePointerClick,
  Pencil,
  Pentagon,
  Plus,
  Search,
  Sparkles,
  Table as TableIcon,
  Tag,
  Telescope,
  Trash2,
  X,
} from 'lucide-react';
import {
  analyzeToolDeepLink,
  type AnalyzeToolId,
} from '@/lib/analyze-tool-ids';
import type {
  MapLayer,
  MapLayerScale,
  MapLayerSearch,
  TerrainStackEntry,
} from '@gratis-gis/shared-types';
import {
  DEFAULT_LAYER_SCALE,
  MAX_GROUP_DEPTH,
  ZOOM_MAX,
  ZOOM_MIN,
  groupDepth,
} from '@gratis-gis/shared-types';
import { Color, Slider, StyleEditor } from './style-editor';
import { RendererEditor } from './renderer-editor';
import { otherEntryOf, takesEditingAway } from './collection-use-guard';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { FilterEditor } from './filter-editor';
import { PopupEditor } from './popup-editor';
import { LabelsEditor } from './labels-editor';
import { ExpressionsEditor, withExpressionFields } from './expressions-editor';
import { TemplateInput } from './template-input';
import { useFieldLabels } from '@/lib/use-field-labels';
import { makeEmptyGroupLayer, uniqueGroupTitle } from './group-factory';
import {
  isTableLayer,
  type GeometryFamily,
  type LayerMetadata,
} from './layer-metadata';
import { LayerSwatch } from './layer-swatch';
import { TabPanel, TabStrip } from '@/components/ui/tab-strip';
import { useT } from '@/lib/i18n/locale-context';
import { scaleDenominator } from '@/lib/web-mercator';
import { toTreeOrder } from '@/lib/layer-tree-order';
import { splitTableLayers } from '@/lib/table-layers';
import { layerExtentUrl } from '@/lib/layer-extent-url';

interface Props {
  layers: MapLayer[];
  metadata: Record<string, LayerMetadata>;
  canEdit: boolean;
  /**
   * Current camera zoom. Rendered as a tick under each scale-range
   * slider so authors can see at a glance whether their thumbs bracket
   * the current view. Updates whenever the map camera changes.
   */
  currentZoom: number;
  onOpenAdd: () => void;
  /**
   * Create a new empty group at the top of the layer list (#70).
   * The factory lives in map-editor so all the MapLayer field
   * defaults stay co-located with the wizard's `makeLayer`. Auto-
   * rename is initiated here once the layer lands.
   */
  onAddGroup: () => void;
  /** Open the attribute table panel (#72). When called from the
   *  per-layer kebab the row passes its own id so the parent can
   *  focus that layer in the table. Called without an id from any
   *  global "open table" affordance (currently the toolbar
   *  toggle), which preserves the default-first-visible behavior.
   *  (#73) */
  onOpenAttributeTable: (focusLayerId?: string) => void;
  /** Fly the camera to a layer's feature extent (#72). The
   *  bounding box is computed in the LayerPanel from cached
   *  metadata, then handed to MapCanvas via this callback. */
  onZoomToLayer: (layerId: string) => void;
  /** #211: make sure the layer's preferred elevation layer is in
   *  the map's terrain stack. Only offered on rows whose source
   *  carries a stamped `preferredElevationItemId`; the handler
   *  lives in map-editor next to the rest of the terrain-stack
   *  mutators. Absent in runtimes that can't edit terrain. */
  onUseLayerElevation?: (layerId: string) => void;
  onChange: (next: MapLayer[]) => void;
  /**
   * The data collections that use this map, when the editor knows them. A change that would take editing away
   * from their crews asks first and names them.
   */
  collectionUse?: { count: number; collections: Array<{ id: string; title: string }> } | null;
  /**
   * Whether to render the "Add layer" / "Add group" split button at
   * the top of the panel. Defaults to true for the map editor's
   * normal authoring experience. Use cases like the Editor item
   * runtime, where the layer list is fixed by the editor's
   * configuration + referenced map, pass false to hide the
   * authoring affordance entirely.
   */
  showAddLayer?: boolean;
  /**
   * #211 (relocated per user feedback): the 3D terrain stack
   * editor, a collapsible section pinned under the layer list.
   * The stack affects how EVERY layer drapes, not just the
   * basemap, and its priority ordering shares the layer list's
   * top-wins mental model, so it lives with the layers rather
   * than in the basemap menu. Absent = section hidden (viewer
   * runtimes and read-only panels).
   */
  terrain?: {
    /** Effective stack, first entry wins. */
    stack: TerrainStackEntry[];
    /** 3D rendering on/off; the stack survives either way (user
     *  feedback: peeking at 2D must not wipe the ordering). */
    enabled: boolean;
    exaggeration?: number;
    /** Elevation layers available to add; null = not fetched
     *  yet (the section triggers onLoad lazily). */
    demLayers: Array<{
      id: string;
      title: string;
      tileUrl: string;
      maxZoom?: number;
    }> | null;
    onLoad: () => void;
    onAdd: (entry: TerrainStackEntry) => void;
    onRemove: (itemId: string) => void;
    onMove: (itemId: string, delta: -1 | 1) => void;
    onToggle: () => void;
    onExaggeration: (v: number) => void;
  };
}

const DRAG_MIME = 'application/x-gg-layer';

/**
 * Left-side layer panel.
 *
 * Per-row affordances:
 *   - Drag handle (HTML5 native drag-and-drop) for reorder.
 *   - Visibility toggle.
 *   - Remove.
 *   - Expand for Symbology / Filters / Popups / Interactions.
 *
 * Layer order mirrors render order (top of list draws {t('mapLayerPanel.terrain.onTop')}).
 */
export function LayerPanel({
  layers,
  metadata,
  canEdit,
  currentZoom,
  onOpenAdd,
  onAddGroup,
  onOpenAttributeTable,
  onZoomToLayer,
  onUseLayerElevation,
  onChange,
  collectionUse = null,
  showAddLayer = true,
  terrain,
}: Props) {
  const t = useT();
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  // Whose settings are open in the column beside the list. One at a
  // time, because the column is the point: settings used to expand
  // under the row, which pushed every layer below it down the page
  // and meant scrolling between the list and the thing you were
  // editing.
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(null);
  // Settings tab for the config column; see LayerRow's `tab` prop.
  const [configTab, setConfigTab] = useState<LayerTab>('style');
  // Where to put that column.
  //
  // It has to be `fixed`, measured off this panel's box, because
  // every container this panel is mounted in clips: BuilderShell's
  // aside is `overflow-hidden` and its inner scroller is
  // `overflow-y-auto`, and the editor's drawer is `overflow-auto`.
  // An absolutely positioned sibling escaping with `left-full` would
  // be laid out correctly and then cropped away to nothing.
  //
  // Tracked with a ResizeObserver rather than measured once, because
  // the shell lets the user drag this panel wider and the settings
  // have to follow the edge they are attached to.
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState<{
    left: number;
    top: number;
    height: number;
  } | null>(null);
  useEffect(() => {
    const el = panelRef.current;
    if (!el || !selectedLayerId) {
      setAnchor(null);
      return;
    }
    // Measure the whole PANEL, not this list.
    //
    // The list is mounted inside the shell's aside, below its title
    // bar, so anchoring to the list starts the settings column a
    // header's height down the screen and the two columns visibly
    // fail to line up. The aside is the thing a reader sees as "the
    // left column", so that is the box to match. Falling back to the
    // list keeps this working in any host that has no aside.
    const box = el.closest('aside') ?? el;
    const measure = () => {
      const r = box.getBoundingClientRect();
      setAnchor({ left: r.right, top: r.top, height: r.height });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [selectedLayerId]);
  // Split-button menu (#70). Open when the user clicks the chevron
  // half of the Add button; closes on outside click. The primary
  // half still does the most-common thing (Add layer) without
  // detouring through a menu.
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!addMenuOpen) return;
    function onDocClick(e: MouseEvent) {
      if (
        addMenuRef.current &&
        e.target instanceof Node &&
        !addMenuRef.current.contains(e.target)
      ) {
        setAddMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [addMenuOpen]);

  // A change that would take editing away from crews who have it now asks first, once, and names the collections.
  const [askBefore, setAskBefore] = useState<{ kind: 'untick' | 'remove'; apply: () => void } | null>(null);
  const crewsUseMap = (collectionUse?.count ?? 0) > 0;
  function updateLayer(id: string, patch: Partial<MapLayer>) {
    const apply = () => onChange(layers.map((l) => (l.id === id ? { ...l, ...patch } : l)));
    if (
      crewsUseMap &&
      patch.interactions?.editingEnabled === false &&
      takesEditingAway(layers, new Set([id]))
    ) {
      setAskBefore({ kind: 'untick', apply });
      return;
    }
    apply();
  }
  function removeLayer(id: string) {
    const apply = () => onChange(layers.filter((l) => l.id !== id));
    if (crewsUseMap && takesEditingAway(layers, new Set([id]))) {
      setAskBefore({ kind: 'remove', apply });
      return;
    }
    apply();
  }
  // What the Interactions tab says next to the "Editable in field deployments" switch.
  function editableNotes(layer: MapLayer): { crews?: string; other?: string } {
    const out: { crews?: string; other?: string } = {};
    if (crewsUseMap && layer.interactions?.editingEnabled === true) {
      out.crews =
        collectionUse!.count === 1
          ? t('mapLayerPanel.collectionUse.noteOne')
          : t('mapLayerPanel.collectionUse.note', { count: collectionUse!.count });
    }
    const other = otherEntryOf(layers, layer);
    if (other) {
      const name = other.title || t('mapLayerPanel.collectionUse.untitled');
      out.other =
        other.interactions?.editingEnabled === true
          ? t('mapLayerPanel.collectionUse.alsoEditable', { name })
          : t('mapLayerPanel.collectionUse.alsoViewOnly', { name });
    }
    return out;
  }
  // Collect every descendant id of a group (#71). Walks the tree
  // rooted at `groupId` so cascade helpers (toggle, opacity, remove,
  // ungroup) handle nested groups correctly: toggling a top-level
  // group flips every descendant's visibility, even those two levels
  // deep. Cycle-safe via the visited set; the editor disallows
  // cycles at edit time but defensive coding here is cheap.
  function collectDescendants(groupId: string): Set<string> {
    const found = new Set<string>([groupId]);
    const queue: string[] = [groupId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const l of layers) {
        if (l.groupId === cur && !found.has(l.id)) {
          found.add(l.id);
          // Continue past nested groups too, so their kids get
          // collected on subsequent passes.
          queue.push(l.id);
        }
      }
    }
    return found;
  }

  // Group operations cascade to children. Groups (#46, #71) live
  // flat in the data (a header row with source.kind='group' + N
  // siblings pointing at the header via groupId); the panel renders
  // them hierarchically and these helpers ensure the cascade matches
  // the visual mental model. Cascade is recursive after #71 so a
  // nested group toggle flips every descendant.
  function toggleGroup(groupId: string) {
    const header = layers.find((l) => l.id === groupId);
    if (!header) return;
    const nextVisible = !header.visible;
    const ids = collectDescendants(groupId);
    onChange(
      layers.map((l) => (ids.has(l.id) ? { ...l, visible: nextVisible } : l)),
    );
  }
  function setGroupOpacity(groupId: string, n: number) {
    const ids = collectDescendants(groupId);
    onChange(layers.map((l) => (ids.has(l.id) ? { ...l, opacity: n } : l)));
  }
  function removeGroup(groupId: string) {
    const ids = collectDescendants(groupId);
    const apply = () => onChange(layers.filter((l) => !ids.has(l.id)));
    if (crewsUseMap && takesEditingAway(layers, ids)) {
      setAskBefore({ kind: 'remove', apply });
      return;
    }
    apply();
  }

  /**
   * Ungroup (#48, #71). Drops the group header but keeps its
   * direct children. Each child's `groupId` is reassigned to the
   * group's own parent (or cleared if the group was top-level), so
   * a nested-then-ungrouped subgroup's children rejoin the parent
   * group correctly instead of getting orphaned to the top.
   * Distinct from removeGroup, which deletes everything; ungroup
   * is the "I no longer want them collected" path.
   *
   * Under exactOptionalPropertyTypes the groupId field has to be
   * OMITTED rather than set to undefined; we use a destructure +
   * rest pattern when clearing.
   */
  function ungroup(groupId: string) {
    const header = layers.find((l) => l.id === groupId);
    const parentId = header?.groupId;
    onChange(
      layers
        .filter((l) => l.id !== groupId)
        .map((l) => {
          if (l.groupId !== groupId) return l;
          if (parentId) {
            return { ...l, groupId: parentId };
          }
          const { groupId: _drop, ...rest } = l;
          return rest as MapLayer;
        }),
    );
  }

  /**
   * Longest chain of nested groups starting at `g` (#71). 1 = group
   * with no nested subgroups; 2 = group containing one level of
   * sub-groups; and so on. Used together with groupDepth to gate
   * drop targets against MAX_GROUP_DEPTH.
   *
   * A leaf layer reports 0 because the depth cap is on group
   * nesting only; leaves can sit at any depth.
   */
  function subtreeGroupSpan(g: MapLayer): number {
    if (g.source.kind !== 'group') return 0;
    let max = 0;
    for (const l of layers) {
      if (l.groupId === g.id && l.source.kind === 'group') {
        const d = subtreeGroupSpan(l);
        if (d > max) max = d;
      }
    }
    return 1 + max;
  }

  /**
   * Whether `dragged` may be moved under `targetGroup` without
   * busting the MAX_GROUP_DEPTH cap (#71). Also rejects self-drops
   * and ancestor cycles (you can't park a parent group inside one
   * of its own descendants).
   *
   * - Leaves: allowed under any group.
   * - Groups: allowed when groupDepth(target) + subtreeGroupSpan(dragged) <= 3.
   *   So a leaf-only group can go under a depth-2 group, but a
   *   group-with-subgroups can only go under a top-level group.
   */
  function canMoveInto(dragged: MapLayer, targetGroup: MapLayer): boolean {
    if (targetGroup.source.kind !== 'group') return false;
    if (dragged.id === targetGroup.id) return false;
    // Cycle check: walk targetGroup's groupId chain; if dragged is
    // an ancestor we'd be creating a cycle.
    let cursor: string | undefined = targetGroup.groupId;
    const seen = new Set<string>([targetGroup.id]);
    while (cursor && !seen.has(cursor)) {
      if (cursor === dragged.id) return false;
      seen.add(cursor);
      const p = layers.find((l) => l.id === cursor);
      cursor = p?.groupId;
    }
    if (dragged.source.kind !== 'group') return true;
    const tgtDepth = groupDepth(targetGroup, layers);
    const span = subtreeGroupSpan(dragged);
    return tgtDepth + span <= MAX_GROUP_DEPTH;
  }

  /**
   * Reorder + (re)assign group membership in one operation (#48,
   * extended in #71 to support group-in-group). Used by drag-drop:
   *   - moveTo  : the row currently at this index becomes the
   *               position the dragged layer occupies post-move.
   *   - groupId : nullable. When set, the dragged layer joins
   *               that group; when null, the layer leaves any
   *               group it was in.
   *
   * Group headers can now ride into another group too, taking
   * their entire subtree along: every descendant has its groupId
   * left alone so the internal hierarchy is preserved. Drops that
   * would exceed MAX_GROUP_DEPTH or create a cycle are silently
   * rejected (the drop target's onDragOver guard already filters
   * these out, but defensive checks here keep us safe against
   * keyboard-driven moves we may add later).
   */
  function moveAndRegroup(
    from: number,
    to: number,
    groupId: string | null,
  ) {
    if (from < 0 || to < 0) return;
    const next = [...layers];
    const moved = next[from];
    if (!moved) return;
    if (groupId) {
      const target = layers.find((l) => l.id === groupId);
      if (!target || !canMoveInto(moved, target)) return;
    }
    next.splice(from, 1);
    // Adjust target index for the splice we just did.
    const adjustedTo = to > from ? to - 1 : to;
    let updated: MapLayer;
    if (groupId) {
      // Both leaves and group headers can take a new groupId now.
      // Descendants of a moved group keep their existing groupId
      // chain so the subtree relocates intact.
      updated = { ...moved, groupId };
    } else if (moved.groupId) {
      // Leave the group: omit groupId rather than set to undefined
      // (exactOptionalPropertyTypes rejects the latter).
      const { groupId: _drop, ...rest } = moved;
      updated = rest as MapLayer;
    } else {
      updated = moved;
    }
    next.splice(adjustedTo, 0, updated);
    // The canvas draws by array position and ignores groups, so the
    // array has to read in the same order as the panel's tree. A group
    // header moved alone would otherwise leave its children drawing
    // in their old place.
    onChange(toTreeOrder(next));
  }

  /**
   * Move a layer into an existing group (or to top level when
   * `targetGroupId` is null). Used by the per-layer kebab's
   * "Move to group" submenu (#72). Drops are silently no-op'd
   * when the target would exceed the depth cap or create a cycle.
   */
  function moveLayerToGroup(layerId: string, targetGroupId: string | null) {
    const idx = layers.findIndex((l) => l.id === layerId);
    if (idx < 0) return;
    if (targetGroupId === null) {
      // Move to top level. Park at index 0 so the freshly
      // promoted layer is easy to find.
      moveAndRegroup(idx, 0, null);
      return;
    }
    const tgtIdx = layers.findIndex((l) => l.id === targetGroupId);
    if (tgtIdx < 0) return;
    moveAndRegroup(idx, tgtIdx + 1, targetGroupId);
  }

  /**
   * Create a brand-new group at the top level and move this layer
   * into it as the only child (#72). Reuses the same factory + title
   * disambiguator the "Add group" menu item uses so the new row's
   * shape exactly matches an empty group created from scratch.
   */
  function createGroupAndMoveLayer(layerId: string) {
    const layer = layers.find((l) => l.id === layerId);
    if (!layer) return;
    const title = uniqueGroupTitle(layers, t('mapLayerPanel.newGroupDefaultTitle'));
    const group = makeEmptyGroupLayer(title);
    const without = layers.filter((l) => l.id !== layerId);
    const child: MapLayer = { ...layer, groupId: group.id };
    onChange([group, child, ...without]);
  }

  /**
   * Compute the set of existing groups a leaf layer can be moved
   * into (#72). Filters by canMoveInto so the kebab menu hides
   * destinations that would break the depth cap or create a cycle.
   * The current parent (if any) is shown but disabled in the UI so
   * users see where the layer is today.
   */
  function groupOptionsFor(layer: MapLayer): MapLayer[] {
    return layers.filter(
      (l) => l.source.kind === 'group' && canMoveInto(layer, l),
    );
  }

  // The layer whose settings are open, resolved from the flat list so
  // the column can render it. A selection pointing at a layer that
  // was since removed resolves to nothing and the column closes,
  // rather than the panel holding a stale id.
  const selectedLayer = selectedLayerId
    ? layers.find((l) => l.id === selectedLayerId) ?? null
    : null;

  return (
    <>
    <div
      ref={panelRef}
      className="flex h-full flex-col border-r border-border bg-surface-1"
    >
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-muted">
          {t('mapLayerPanel.title')}
        </h3>
        {canEdit && showAddLayer ? (
          <div ref={addMenuRef} className="relative inline-flex">
            {/* Split-button: primary half does the most-common
                action (Add layer); chevron half opens a tiny menu
                with the secondary actions (Add group, today). */}
            <button
              type="button"
              onClick={() => {
                setAddMenuOpen(false);
                onOpenAdd();
              }}
              className="inline-flex h-7 items-center gap-1 rounded-l-md border border-r-0 border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 shadow-card hover:bg-surface-2"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('mapLayerPanel.addLayer')}
            </button>
            <button
              type="button"
              onClick={() => setAddMenuOpen((o) => !o)}
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              aria-label={t('mapLayerPanel.moreAddOptions')}
              className="inline-flex h-7 w-6 items-center justify-center rounded-r-md border border-border bg-surface-1 text-xs text-ink-1 shadow-card hover:bg-surface-2"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
            {addMenuOpen ? (
              <div
                role="menu"
                className="absolute right-0 top-8 z-20 w-44 overflow-hidden rounded-md border border-border bg-surface-1 text-xs shadow-overlay"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAddMenuOpen(false);
                    onOpenAdd();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-ink-1 hover:bg-surface-2"
                >
                  <Plus className="h-3.5 w-3.5 text-muted" />
                  {t('mapLayerPanel.addLayer')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAddMenuOpen(false);
                    onAddGroup();
                  }}
                  className="flex w-full items-center gap-2 border-t border-border px-3 py-2 text-left text-ink-1 hover:bg-surface-2"
                >
                  <FolderPlus className="h-3.5 w-3.5 text-muted" />
                  {t('mapLayerPanel.addGroup')}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {layers.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center">
          <div className="max-w-[18rem]">
            <Sparkles className="mx-auto mb-2 h-5 w-5 text-muted" />
            <p className="text-xs text-muted">
              {t('mapLayerPanel.emptyNoLayers')}{' '}
              {canEdit
                ? t('mapLayerPanel.emptyCanEdit')
                : t('mapLayerPanel.emptyViewer')}
            </p>
          </div>
        </div>
      ) : (
        <ul className="flex-1 overflow-y-auto">
          {(() => {
            // Recursive walker (#71). Groups can now contain other
            // groups, so we render the tree depth-first: each header
            // emits its row, then we descend into children that name
            // it as their groupId. Children are rendered in their
            // document order (the position they sit in `layers`).
            const headerIds = new Set<string>();
            for (const l of layers) {
              if (l.source.kind === 'group') headerIds.add(l.id);
            }
            // Tables draw nothing, so they leave the tree and get
            // their own section below it (see lib/table-layers).
            const { tree, tables } = splitTableLayers(
              layers,
              (id) => metadata[id]?.isTable === true,
            );
            const childrenByGroup = new Map<string, MapLayer[]>();
            for (const l of tree) {
              if (l.groupId && headerIds.has(l.groupId)) {
                const arr = childrenByGroup.get(l.groupId) ?? [];
                arr.push(l);
                childrenByGroup.set(l.groupId, arr);
              }
            }

            function renderRows(
              items: MapLayer[],
              depth: number,
            ): React.ReactElement[] {
              const out: React.ReactElement[] = [];
              for (const layer of items) {
                const i = layers.findIndex((l) => l.id === layer.id);
                if (layer.source.kind === 'group') {
                  const kids = childrenByGroup.get(layer.id) ?? [];
                  out.push(
                    <div
                      key={layer.id}
                      style={depth > 0 ? { paddingLeft: '14px' } : undefined}
                      className={
                        depth > 0 ? 'border-l-2 border-warn/25' : ''
                      }
                    >
                      <GroupHeaderRow
                        layer={layer}
                        index={i}
                        childCount={kids.length}
                        canEdit={canEdit}
                        currentZoom={currentZoom}
                        dragging={dragFrom === i}
                        onDragStart={() => setDragFrom(i)}
                        onDragEnd={() => {
                          setDragFrom(null);
                          setDragOver(null);
                        }}
                        onToggle={() => toggleGroup(layer.id)}
                        onOpacity={(n) => setGroupOpacity(layer.id, n)}
                        onRemove={() => removeGroup(layer.id)}
                        onRename={(title) =>
                          updateLayer(layer.id, { title })
                        }
                        onPatch={(p) => updateLayer(layer.id, p)}
                        onUngroup={() => ungroup(layer.id)}
                        onDropOnHeader={(sourceIdx) => {
                          if (sourceIdx === i) return;
                          moveAndRegroup(sourceIdx, i + 1, layer.id);
                        }}
                      />
                    </div>,
                  );
                  // Recurse into this group's children. Indent one
                  // more level by passing depth+1; the wrapper div
                  // adds the visual nesting cue.
                  const inner = renderRows(kids, depth + 1);
                  for (const node of inner) out.push(node);
                  continue;
                }
                const ki = i;
                out.push(
                  <div
                    key={layer.id}
                    style={depth > 0 ? { paddingLeft: '14px' } : undefined}
                    className={
                      depth > 0 ? 'border-l-2 border-warn/25' : ''
                    }
                  >
                    <LayerRow
                      layer={layer}
                      index={ki}
                      metadata={
                        metadata[layer.id] ?? {
                          fields: [],
                          valuesByField: {},
                          sampleProperties: null,
                          featureCollection: null,
                          geometryTypes: new Set(),
                          isTable: false,
                          error: null,
                          loading: true,
                        }
                      }
                      canEdit={canEdit}
                      currentZoom={currentZoom}
                      dragging={dragFrom === ki}
                      dropTarget={dragOver === ki}
                      onDragStart={() => setDragFrom(ki)}
                      onDragEnd={() => {
                        setDragFrom(null);
                        setDragOver(null);
                      }}
                      onDragEnter={() => setDragOver(ki)}
                      onDrop={(sourceIdx) =>
                        // Dragging down lands below the target row and
                        // dragging up lands above it. Always inserting
                        // above made a drop on the next row a no-op
                        // and the last place unreachable.
                        moveAndRegroup(
                          sourceIdx,
                          sourceIdx < ki ? ki + 1 : ki,
                          layer.groupId ?? null,
                        )
                      }
                      onToggle={() =>
                        updateLayer(layer.id, { visible: !layer.visible })
                      }
                      onOpacity={(n) =>
                        updateLayer(layer.id, { opacity: n })
                      }
                      onRemove={() => removeLayer(layer.id)}
                      onPatch={(p) => updateLayer(layer.id, p)}
                      editableNotes={editableNotes(layer)}
                      onOpenAttributeTable={() =>
                        onOpenAttributeTable(layer.id)
                      }
                      onZoomToExtent={() => onZoomToLayer(layer.id)}
                      {...(onUseLayerElevation
                        ? {
                            onUseLayerElevation: () =>
                              onUseLayerElevation(layer.id),
                          }
                        : {})}
                      groupOptions={groupOptionsFor(layer)}
                      onMoveToGroup={(gid) =>
                        moveLayerToGroup(layer.id, gid)
                      }
                      onMoveToNewGroup={() =>
                        createGroupAndMoveLayer(layer.id)
                      }
                      selected={selectedLayerId === layer.id}
                      onSelect={() =>
                        setSelectedLayerId((cur) =>
                          cur === layer.id ? null : layer.id,
                        )
                      }
                    />
                  </div>,
                );
              }
              return out;
            }

            // Roots = layers with no parent group (or whose groupId
            // points at something we don't recognise as a header).
            const roots = tree.filter(
              (l) => !l.groupId || !headerIds.has(l.groupId),
            );
            const rows = renderRows(roots, 0);
            if (tables.length > 0) {
              rows.push(
                <li
                  key="__tables-heading"
                  className="border-t border-border px-3 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wide text-muted"
                >
                  {t('mapLayerPanel.tablesHeading')}
                </li>,
              );
              for (const node of renderRows(tables, 0)) rows.push(node);
            }
            return rows;
          })()}
        </ul>
      )}
      {terrain ? <TerrainSection terrain={terrain} /> : null}
    </div>
    {/* The settings column. Rendered from the same LayerRow so the
        two cannot describe the layer differently; see its `renderAs`
        prop for why it is one component and not two. */}
    {selectedLayer && anchor ? (
      <LayerRow
        anchor={anchor}
        key={selectedLayer.id}
        renderAs="config"
        tab={configTab}
        onTabChange={setConfigTab}
        layer={selectedLayer}
        index={layers.indexOf(selectedLayer)}
        metadata={
          metadata[selectedLayer.id] ?? {
            fields: [],
            valuesByField: {},
            sampleProperties: null,
            featureCollection: null,
            geometryTypes: new Set(),
            isTable: false,
            error: null,
            loading: true,
          }
        }
        canEdit={canEdit}
        currentZoom={currentZoom}
        dragging={false}
        dropTarget={false}
        onDragStart={() => undefined}
        onDragEnd={() => undefined}
        onDragEnter={() => undefined}
        onDrop={() => undefined}
        onToggle={() =>
          updateLayer(selectedLayer.id, { visible: !selectedLayer.visible })
        }
        onOpacity={(v) => updateLayer(selectedLayer.id, { opacity: v })}
        onRemove={() => removeLayer(selectedLayer.id)}
        onPatch={(patch) => updateLayer(selectedLayer.id, patch)}
        editableNotes={editableNotes(selectedLayer)}
        onOpenAttributeTable={() => onOpenAttributeTable(selectedLayer.id)}
        onZoomToExtent={() => onZoomToLayer(selectedLayer.id)}
        {...(onUseLayerElevation
          ? {
              onUseLayerElevation: () =>
                onUseLayerElevation(selectedLayer.id),
            }
          : {})}
        groupOptions={[]}
        onMoveToGroup={() => undefined}
        onMoveToNewGroup={() => undefined}
        selected
        onSelect={() => setSelectedLayerId(null)}
      />
    ) : null}
    <ConfirmDialog
      open={askBefore !== null}
      onCancel={() => setAskBefore(null)}
      onConfirm={() => {
        askBefore?.apply();
        setAskBefore(null);
      }}
      tone="primary"
      title={t(askBefore?.kind === 'remove' ? 'mapLayerPanel.collectionUse.removeTitle' : 'mapLayerPanel.collectionUse.untickTitle')}
      description={t(askBefore?.kind === 'remove' ? 'mapLayerPanel.collectionUse.removeBody' : 'mapLayerPanel.collectionUse.untickBody')}
      confirmLabel={t(askBefore?.kind === 'remove' ? 'mapLayerPanel.collectionUse.removeConfirm' : 'mapLayerPanel.collectionUse.untickConfirm')}
    >
      <ul className="mt-2 list-disc space-y-0.5 pl-5 text-sm">
        {(collectionUse?.collections ?? []).map((c) => (
          <li key={c.id}>{c.title}</li>
        ))}
      </ul>
      {collectionUse && collectionUse.count > collectionUse.collections.length ? (
        <p className="mt-1 text-sm text-muted">
          {t('mapLayerPanel.collectionUse.more', { count: collectionUse.count - collectionUse.collections.length })}
        </p>
      ) : null}
    </ConfirmDialog>
    </>
  );
}

/**
 * #211 (relocated per user feedback): the map's 3D terrain stack,
 * pinned under the layer list. The ground sits beneath the layers
 * it lifts, and the stack's priority ordering reads exactly like
 * the layer list above it: nearer the top wins where elevation
 * layers overlap.
 */
function TerrainSection({
  terrain,
}: {
  terrain: NonNullable<Props['terrain']>;
}) {
  const t = useT();
  const {
    stack,
    enabled,
    exaggeration,
    demLayers,
    onLoad,
    onAdd,
    onRemove,
    onMove,
    onToggle,
    onExaggeration,
  } = terrain;
  const [expanded, setExpanded] = useState(stack.length > 0);
  // Resolve stack-entry titles (and the add list) lazily: on first
  // expand, or immediately when the map already has terrain so the
  // rows never render as placeholders.
  useEffect(() => {
    if (expanded || stack.length > 0) onLoad();
  }, [expanded, stack.length, onLoad]);

  // Nothing to offer and nothing applied: hide the section rather
  // than render a dead end (matches the old basemap-menu gating).
  if (demLayers !== null && demLayers.length === 0 && stack.length === 0) {
    return null;
  }
  const inStack = new Set(stack.map((e) => e.itemId));
  const available = (demLayers ?? []).filter((d) => !inStack.has(d.id));
  const titleOf = (itemId: string) =>
    (demLayers ?? []).find((d) => d.id === itemId)?.title ?? t('mapLayerPanel.terrain.elevationLayerFallback');

  return (
    <div className="border-t border-border">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-muted hover:bg-surface-2"
        aria-expanded={expanded}
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
        <Mountain className="h-3.5 w-3.5" />
        <span>{t('mapLayerPanel.terrain.title')}</span>
        <span className="ml-auto text-2xs font-normal normal-case tracking-normal">
          {stack.length === 0
            ? t('mapLayerPanel.terrain.statusOff')
            : enabled
              ? t('mapLayerPanel.terrain.statusSurfaces', { count: stack.length })
              : t('mapLayerPanel.terrain.statusSurfacesOff', { count: stack.length })}
        </span>
      </button>
      {expanded ? (
        <div className="space-y-2 px-3 pb-3">
          {stack.length > 0 ? (
            /* Dormant styling while 3D is off: the list stays fully
               editable (build the stack in 2D, then flip it on) but
               reads as inactive. */
            <ul className={`space-y-0.5 ${enabled ? '' : 'opacity-60'}`}>
              {stack.map((entry, i) => {
                const title = titleOf(entry.itemId);
                return (
                  <li
                    key={entry.itemId}
                    className="flex items-center gap-1 rounded px-1 py-0.5 text-xs text-ink-1"
                  >
                    <span className="min-w-0 flex-1 truncate">{title}</span>
                    {i === 0 && stack.length > 1 ? (
                      <span className="shrink-0 text-2xs uppercase tracking-wide text-muted">
                        {t('mapLayerPanel.terrain.onTop')}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onMove(entry.itemId, -1)}
                      disabled={i === 0}
                      className="shrink-0 rounded p-0.5 text-muted enabled:hover:bg-surface-2 enabled:hover:text-ink-1 disabled:opacity-30"
                      aria-label={t('mapLayerPanel.terrain.moveUpAria', { title })}
                      title={t('mapLayerPanel.terrain.moveUpTitle')}
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onMove(entry.itemId, 1)}
                      disabled={i === stack.length - 1}
                      className="shrink-0 rounded p-0.5 text-muted enabled:hover:bg-surface-2 enabled:hover:text-ink-1 disabled:opacity-30"
                      aria-label={t('mapLayerPanel.terrain.moveDownAria', { title })}
                      title={t('mapLayerPanel.terrain.moveDownTitle')}
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemove(entry.itemId)}
                      className="shrink-0 rounded p-0.5 text-muted hover:bg-surface-2 hover:text-ink-1"
                      aria-label={t('mapLayerPanel.terrain.removeFromTerrainAria', { title })}
                      title={t('mapLayerPanel.terrain.remove')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {stack.length > 1 ? (
            <p className="text-2xs leading-snug text-muted">
              {t('mapLayerPanel.terrain.overlapHint')}
            </p>
          ) : null}
          {demLayers === null ? (
            <p className="text-2xs text-muted">
              {t('mapLayerPanel.terrain.loadingElevation')}
            </p>
          ) : available.length > 0 ? (
            <div>
              <p className="px-1 py-0.5 text-2xs uppercase tracking-wide text-muted">
                {stack.length > 0 ? t('mapLayerPanel.terrain.addElevation') : t('mapLayerPanel.terrain.turnOn3dWith')}
              </p>
              <ul>
                {available.map((d) => (
                  <li key={d.id}>
                    <button
                      type="button"
                      onClick={() =>
                        onAdd({
                          itemId: d.id,
                          tileUrl: d.tileUrl,
                          ...(typeof d.maxZoom === 'number'
                            ? { maxZoom: d.maxZoom }
                            : {}),
                        })
                      }
                      className="flex w-full items-center gap-1.5 rounded px-1 py-1 text-left text-xs text-ink-1 hover:bg-surface-2"
                    >
                      <Plus className="h-3 w-3 shrink-0 text-muted" />
                      <span className="truncate">{d.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {stack.length > 0 ? (
            <>
              {enabled ? (
                <div>
                  <label className="flex items-center justify-between text-2xs text-muted">
                    <span>{t('mapLayerPanel.terrain.heightBoost')}</span>
                    <span className="font-medium text-ink-1">
                      {(exaggeration ?? 1).toFixed(2).replace(/\.?0+$/, '')}x
                    </span>
                  </label>
                  <input
                    type="range"
                    min={0.5}
                    max={3}
                    step={0.25}
                    value={exaggeration ?? 1}
                    onChange={(e) => onExaggeration(Number(e.target.value))}
                    className="mt-1 w-full accent-accent"
                    aria-label={t('mapLayerPanel.terrain.heightBoostAria')}
                  />
                  <p className="mt-0.5 text-2xs leading-snug text-muted">
                    {t('mapLayerPanel.terrain.heightBoostHint')}
                  </p>
                </div>
              ) : (
                <p className="text-2xs leading-snug text-muted">
                  {t('mapLayerPanel.terrain.terrainOffHint')}
                </p>
              )}
              {/* On/off toggle, NOT a clear (user feedback): peeking
                  at the map in 2D must never cost the stack. */}
              <button
                type="button"
                onClick={onToggle}
                className="rounded border border-border px-2 py-1 text-2xs font-medium text-ink-1 hover:bg-surface-2"
              >
                {enabled ? t('mapLayerPanel.terrain.turnOff3d') : t('mapLayerPanel.terrain.turnOn3d')}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface RowProps {
  layer: MapLayer;
  index: number;
  metadata: LayerMetadata;
  canEdit: boolean;
  currentZoom: number;
  dragging: boolean;
  dropTarget: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragEnter: () => void;
  onDrop: (sourceIdx: number) => void;
  onToggle: () => void;
  onOpacity: (n: number) => void;
  onRemove: () => void;
  onPatch: (patch: Partial<MapLayer>) => void;
  /** What to say next to the "Editable in field deployments" switch: the collections that use the map, and the
   *  state of another entry of the same layer. */
  editableNotes?: { crews?: string; other?: string };
  /** Open the attribute table panel, focused on this layer (#73). */
  onOpenAttributeTable: () => void;
  /** Fly the camera to this layer's feature extent (#72). */
  onZoomToExtent: () => void;
  /** #211: put this layer's preferred elevation into the terrain
   *  stack (see Props.onUseLayerElevation). */
  onUseLayerElevation?: () => void;
  /** Existing groups this layer can validly move into. The list
   *  is pre-filtered against MAX_GROUP_DEPTH and cycle rules so
   *  the kebab submenu only shows landing pads that will actually
   *  accept the drop. (#72) */
  groupOptions: MapLayer[];
  /** Move this layer into an existing group (or to top level when
   *  null). Pairs with `groupOptions` for the submenu. (#72) */
  onMoveToGroup: (targetGroupId: string | null) => void;
  /** Create a new group and move this layer into it as its sole
   *  child. Used by the "+ New group" submenu item. (#72) */
  onMoveToNewGroup: () => void;
  /** True when this layer's settings are the ones open beside the
   *  list. Only affects the row's appearance. */
  selected?: boolean;
  /** Open (or close) this layer's settings column. */
  onSelect?: () => void;
  /**
   * Which half to draw: the compact row for the list, or the settings
   * for the column beside it. Defaults to the row.
   */
  renderAs?: 'row' | 'config';
  /**
   * Viewport box of the list this settings column attaches to, when
   * `renderAs` is 'config'. It positions `fixed`, because every
   * container the panel is mounted in clips overflow; see the
   * measurement in LayerPanel.
   */
  anchor?: { left: number; top: number; height: number };
  /** Settings tab, held by the panel for the config column so it
   *  carries over from one selected layer to the next. */
  tab?: LayerTab;
  onTabChange?: (next: LayerTab) => void;
}

/**
 * The groups of layer settings, as tabs.
 *
 * They were six stacked collapsible sections in one column, so
 * reaching Popups meant scrolling past the whole of Symbology, and
 * comparing a label setting against a filter meant opening two and
 * scrolling between them. Tabs make each group a fixed, shallow
 * surface. The cost is never seeing two groups at once, which is the
 * right trade here because they are genuinely independent: nobody
 * tunes a colour ramp and a popup template together.
 *
 * Six became four by folding the two smallest into the group they
 * belong to. Scale is when a style draws, so it lives under Style.
 * Interactions is mostly popup triggers and hover behaviour, so it
 * lives under Popup, which also repairs an older split that put the
 * popup on/off switch in a different section from the popup's own
 * content.
 */
type LayerTab =
  | 'style'
  | 'labels'
  | 'filter'
  | 'popup'
  | 'expressions'
  | 'interactions';

/**
 * Tab strip for the layer settings.
 *
 * The roving-tabindex implementation this used to carry inline now
 * lives in `@/components/ui/tab-strip`, because the item detail page
 * needed the same behaviour and a second hand-rolled copy would have
 * been a second chance to forget the keyboard handling. The wrapper
 * survives so the layer-panel call sites keep their narrow, typed
 * signature instead of repeating the tab list and the id prefix.
 */
function LayerTabStrip({
  value,
  onChange,
}: {
  value: LayerTab;
  onChange: (next: LayerTab) => void;
}) {
  const t = useT();
  const tabs: ReadonlyArray<{ id: LayerTab; label: string }> = [
    { id: 'style', label: t('mapLayerPanel.tabs.style') },
    { id: 'labels', label: t('mapLayerPanel.tabs.labels') },
    { id: 'filter', label: t('mapLayerPanel.tabs.filter') },
    { id: 'popup', label: t('mapLayerPanel.tabs.popup') },
    { id: 'expressions', label: t('mapLayerExpressions.tab') },
    { id: 'interactions', label: t('mapLayerPanel.tabs.actions') },
  ];
  return (
    <TabStrip
      tabs={tabs}
      value={value}
      onChange={onChange}
      ariaLabel={t('mapLayerPanel.layerSettingsAria')}
      idPrefix="layer"
      variant="fill"
    />
  );
}

/** Content area for one tab. */
function LayerTabPanel({
  tab,
  active,
  children,
}: {
  tab: LayerTab;
  active: LayerTab;
  children: React.ReactNode;
}) {
  return (
    <TabPanel
      tab={tab}
      active={active}
      idPrefix="layer"
      className="px-3 pb-3 pt-3"
    >
      {children}
    </TabPanel>
  );
}

function LayerRow({
  layer,
  index,
  metadata,
  canEdit,
  currentZoom,
  dragging,
  dropTarget,
  onDragStart,
  onDragEnd,
  onDragEnter,
  onDrop,
  onToggle,
  onOpacity,
  onRemove,
  onPatch,
  editableNotes,
  onOpenAttributeTable,
  onZoomToExtent,
  onUseLayerElevation,
  groupOptions,
  onMoveToGroup,
  onMoveToNewGroup,
  selected = false,
  onSelect,
  renderAs,
  anchor,
  tab: tabProp,
  onTabChange,
}: RowProps) {
  const t = useT();
  // Which half of itself to draw. The settings live in their own
  // column beside the list rather than expanding under the row, so
  // this component renders twice for the selected layer: once as a
  // compact row in the list, once as the config panel.
  //
  // Two renders of one component rather than two components, because
  // the config body reads about a dozen locals derived up here (the
  // source narrowings, the patch helpers, the tab). Splitting it
  // would mean recreating all of them in a second place and keeping
  // the two in step.
  const mode = renderAs ?? 'row';
  // Table layers (non-spatial sublayers from arcgis services) carry
  // attribute data but no geometry, so the cartographic editors
  // (symbology, labels, filters, popups, interactions, scale) and
  // the legend's geometry swatches are not meaningful. We detect
  // them once metadata has loaded and suppress the irrelevant UI.
  // (#73)
  // Expression fields show up wherever a field can be picked, as
  // `expr.<name>`, since the tiles carry them as properties.
  const fieldLabels = useFieldLabels(layer.source);
  const editorMetadata = useMemo(
    () => ({ ...metadata, fields: withExpressionFields(metadata.fields, layer), fieldLabels }),
    [metadata, layer, fieldLabels],
  );
  const isTable = isTableLayer(layer, metadata);
  // #179 unit 3: point-cloud layers render through the 3D overlay,
  // not the 2D pipeline, so the geometry-bound editors (symbology,
  // labels, popups, filters, attribute table) don't apply. They
  // get their own compact style options instead.
  const isPointCloud = layer.source.kind === 'point-cloud';
  // #185: tile layers are prerendered imagery; no attributes, no
  // geometry-bound editors. Opacity + zoom-to-coverage is the whole
  // control surface.
  const isTileOverlay = layer.source.kind === 'tile';
  // Analyze quick actions only for portal data_layer sources — the
  // guided forms live on that item's Data tab (`?tool=` deep link).
  const dataLayerSource =
    layer.source.kind === 'data-layer' ? layer.source : null;
  // Narrowed alias: the JSX guard's narrowing doesn't survive into
  // onChange closures, so spreads there see the wide union without
  // this.
  const pcSource = layer.source.kind === 'point-cloud' ? layer.source : null;
  // Shown as a pill in the settings header. Now that the settings sit
  // in their own column rather than under the row, the header has to
  // say what kind of thing it is editing; "polygon" vs "table" is the
  // first question anyone asks of an unfamiliar layer, and it decides
  // which of the tabs will be useful.
  const geometryLabel = isTable
    ? t('mapLayerPanel.geometryKind.table')
    : isPointCloud
      ? t('mapLayerPanel.geometryKind.pointCloud')
      : isTileOverlay
        ? t('mapLayerPanel.geometryKind.imagery')
        : metadata.geometryTypes && metadata.geometryTypes.size > 0
          ? [...metadata.geometryTypes].sort().join(' + ')
          : null;
  // Which group of layer settings is showing. An author working
  // through popups on several layers should not be sent back to Style
  // each time, but the config column is keyed by layer id and mounts
  // fresh per selection, so LayerPanel holds the tab and passes it in.
  // The local state is the fallback when no one does.
  const [localTab, setLocalTab] = useState<LayerTab>('style');
  const tab = tabProp ?? localTab;
  const setTab = onTabChange ?? setLocalTab;
  // Inline rename (#72). Click the title or the kebab's Rename
  // item to start; commit on blur or Enter, cancel on Escape.
  // Same pattern as GroupHeaderRow so the two row types feel
  // identical to the user.
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(layer.title);
  // Kebab menu (#72). Opens on click of the three-dot button;
  // closes on outside click or Escape. Holds the move-to-group
  // submenu state too so we can toggle it inline without a
  // floating popover library.
  const [menuOpen, setMenuOpen] = useState(false);
  const [moveSubOpen, setMoveSubOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!menuOpen) return;
    function onDocClick(e: MouseEvent) {
      if (
        menuRef.current &&
        e.target instanceof Node &&
        !menuRef.current.contains(e.target)
      ) {
        setMenuOpen(false);
        setMoveSubOpen(false);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        setMoveSubOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  // Drag-and-drop: the row itself is the drag source and drop target.
  // We carry the source index in dataTransfer so cross-list drops would
  // also work if we ever add them; today the list is intra-panel.
  function handleDragStart(e: React.DragEvent) {
    e.dataTransfer.setData(DRAG_MIME, String(index));
    e.dataTransfer.effectAllowed = 'move';
    onDragStart();
  }
  function handleDragOver(e: React.DragEvent) {
    if (!e.dataTransfer.types.includes(DRAG_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  }
  function handleDragEnter() {
    onDragEnter();
  }
  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    const raw = e.dataTransfer.getData(DRAG_MIME);
    const from = Number(raw);
    if (!Number.isFinite(from)) return;
    onDrop(from);
    onDragEnd();
  }

  // The settings column. Its own header, because once the panel
  // is no longer physically under the row it has to say which
  // layer it belongs to, and the geometry pill answers the first
  // question anyone asks of an unfamiliar layer.
  if (mode === 'config') {
    return (
      <div
        className="fixed z-30 flex min-h-0 w-88 flex-col border-r border-border bg-surface-1 shadow-xl"
        style={
          anchor
            ? { left: anchor.left, top: anchor.top, height: anchor.height }
            : undefined
        }
      >
        {/* Matches BuilderShell's PanelHeader exactly (h-9, surface-2,
            px-2) so the two columns share one title-bar line rather
            than stepping down beside each other. */}
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-surface-2 px-2">
          <span className="min-w-0 flex-1 truncate text-2xs font-semibold uppercase tracking-wide text-ink-0">
            {layer.title}
          </span>
          {geometryLabel ? (
            <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-muted">
              {geometryLabel}
            </span>
          ) : null}
          <button
            type="button"
            onClick={onSelect}
            aria-label={t('mapLayerPanel.closeSettingsAria')}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink-1"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="space-y-0 border-t border-border bg-surface-2">
            {/* Tables (no geometry) skip the cartographic editors:
                opacity / symbology / labels / filters / popups /
                interactions / scale all manipulate something visual,
                and a table never renders. Show an unobtrusive hint
                instead so the user knows where to look. (#73) */}
            {pcSource ? (
              /* #179 unit 3: compact 3D style options. Persisted on
                 the layer source. Each point-cloud layer drives its
                 own overlay control, so these are honestly per-layer
                 (user feedback). */
              <div className="space-y-2 px-3 py-3">
                <label className="flex items-center justify-between gap-2 text-2xs uppercase tracking-wide text-muted">
                  <span>{t('mapLayerPanel.pointCloud.colorBy')}</span>
                  <select
                    value={
                      pcSource.colorScheme ??
                      (pcSource.hasRgb ? 'rgb' : 'elevation')
                    }
                    disabled={!canEdit}
                    onChange={(e) =>
                      onPatch({
                        source: {
                          ...pcSource,
                          colorScheme: e.target.value as
                            | 'elevation'
                            | 'intensity'
                            | 'classification'
                            | 'rgb',
                        },
                      })
                    }
                    className="rounded border border-border bg-surface-0 px-1.5 py-1 text-xs normal-case text-ink-0 disabled:opacity-50"
                  >
                    <option value="elevation">{t('mapLayerPanel.pointCloud.elevation')}</option>
                    <option value="intensity">{t('mapLayerPanel.pointCloud.intensity')}</option>
                    <option value="classification">{t('mapLayerPanel.pointCloud.classification')}</option>
                    <option value="rgb" disabled={!pcSource.hasRgb}>
                      {t('mapLayerPanel.pointCloud.rgb')} {pcSource.hasRgb ? '' : t('mapLayerPanel.pointCloud.rgbNotInFile')}
                    </option>
                  </select>
                </label>
                {/* Colormap only shapes elevation / intensity ramps;
                    classification and RGB bring their own colors. */}
                {(pcSource.colorScheme ?? 'elevation') === 'elevation' ||
                pcSource.colorScheme === 'intensity' ? (
                  <label className="flex items-center justify-between gap-2 text-2xs uppercase tracking-wide text-muted">
                    <span>{t('mapLayerPanel.pointCloud.colorRamp')}</span>
                    <select
                      value={pcSource.colormap ?? 'viridis'}
                      disabled={!canEdit}
                      onChange={(e) =>
                        onPatch({
                          source: {
                            ...pcSource,
                            colormap: e.target
                              .value as NonNullable<typeof pcSource.colormap>,
                          },
                        })
                      }
                      className="rounded border border-border bg-surface-0 px-1.5 py-1 text-xs normal-case text-ink-0 disabled:opacity-50"
                    >
                      <option value="viridis">{t('mapLayerPanel.colormap.viridis')}</option>
                      <option value="plasma">{t('mapLayerPanel.colormap.plasma')}</option>
                      <option value="inferno">{t('mapLayerPanel.colormap.inferno')}</option>
                      <option value="magma">{t('mapLayerPanel.colormap.magma')}</option>
                      <option value="cividis">{t('mapLayerPanel.colormap.cividis')}</option>
                      <option value="turbo">{t('mapLayerPanel.colormap.turbo')}</option>
                      <option value="terrain">{t('mapLayerPanel.colormap.terrain')}</option>
                      <option value="coolwarm">{t('mapLayerPanel.colormap.coolwarm')}</option>
                      <option value="gray">{t('mapLayerPanel.colormap.gray')}</option>
                    </select>
                  </label>
                ) : null}
                <label className="flex items-center justify-between text-2xs uppercase tracking-wide text-muted">
                  <span>{t('mapLayerPanel.pointCloud.pointSize')}</span>
                  <span className="tabular-nums">
                    {(pcSource.pointSize ?? 2).toFixed(1)}
                  </span>
                </label>
                <input
                  type="range"
                  min={0.5}
                  max={6}
                  step={0.5}
                  value={pcSource.pointSize ?? 2}
                  disabled={!canEdit}
                  onChange={(e) =>
                    onPatch({
                      source: {
                        ...pcSource,
                        pointSize: Number(e.target.value),
                      },
                    })
                  }
                  className="w-full accent-accent disabled:opacity-50"
                />
                <label className="flex items-center justify-between text-2xs uppercase tracking-wide text-muted">
                  <span>{t('mapLayerPanel.opacity')}</span>
                  <span className="tabular-nums">
                    {Math.round(layer.opacity * 100)}%
                  </span>
                </label>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={layer.opacity}
                  disabled={!canEdit}
                  onChange={(e) => onOpacity(Number(e.target.value))}
                  className="w-full accent-accent disabled:opacity-50"
                />
                <p className="text-2xs leading-relaxed text-muted">
                  {t('mapLayerPanel.pointCloud.hint')}
                </p>
              </div>
            ) : isTable ? (
              <div className="px-3 py-3 text-xs text-muted">
                {t('mapLayerPanel.tableLayerHint')}
              </div>
            ) : (
              <div className="px-3 py-3">
                <label className="flex items-center justify-between text-2xs uppercase tracking-wide text-muted">
                  <span>{t('mapLayerPanel.opacity')}</span>
                  <span className="tabular-nums">
                    {Math.round(layer.opacity * 100)}%
                  </span>
                </label>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={layer.opacity}
                  disabled={!canEdit}
                  onChange={(e) => onOpacity(Number(e.target.value))}
                  className="mt-1 w-full accent-accent disabled:opacity-50"
                />
              </div>
            )}
  
            {canEdit && !isTable && !isPointCloud && !isTileOverlay ? (
              <>
                <LayerTabStrip value={tab} onChange={setTab} />
  
                <LayerTabPanel tab="style" active={tab}>
                  <RendererEditor
                    value={layer.renderer}
                    metadata={editorMetadata}
                    layer={layer}
                    onChange={(renderer) => onPatch({ renderer })}
                  />
                  <div className="mt-3 border-t border-border pt-3">
                    <StyleEditor
                      value={layer.style}
                      onChange={(style) => onPatch({ style })}
                      {...(metadata.geometryTypes
                        ? { geometryTypes: metadata.geometryTypes }
                        : {})}
                      fields={editorMetadata.fields}
                    />
                  </div>
                  <div className="mt-3 border-t border-border pt-3">
                    <ScaledSymbologyEditor
                      layer={layer}
                      onPatch={onPatch}
                      currentZoom={currentZoom}
                      {...(metadata.geometryTypes
                        ? { geometryTypes: metadata.geometryTypes }
                        : {})}
                    />
                  </div>
                  <div className="mt-3 border-t border-border pt-3">
                    <p className="mb-1.5 text-2xs font-medium uppercase tracking-wide text-muted">
                      {t('mapLayerPanel.visibleZoomRange')}
                    </p>
                    {/* The layer's own range only. The labels range
                        lives on the same object but belongs beside
                        the labels, which is where an author looks
                        for it. */}
                    <ScaleEditor
                      value={layer.scale ?? DEFAULT_LAYER_SCALE}
                      currentZoom={currentZoom}
                      onChange={(scale) => onPatch({ scale })}
                      show="layer"
                    />
                  </div>
                </LayerTabPanel>

                <LayerTabPanel tab="labels" active={tab}>
                  <LabelsEditor
                    value={layer.labels}
                    metadata={editorMetadata}
                    onChange={(labels) => onPatch({ labels })}
                  />
                  <div className="mt-3 border-t border-border pt-3">
                    <ScaleEditor
                      value={layer.scale ?? DEFAULT_LAYER_SCALE}
                      currentZoom={currentZoom}
                      onChange={(scale) => onPatch({ scale })}
                      show="labels"
                    />
                  </div>
                </LayerTabPanel>
  
                <LayerTabPanel tab="filter" active={tab}>
                  <FilterEditor
                    value={layer.filter}
                    metadata={editorMetadata}
                    onChange={(filter) => onPatch({ filter })}
                  />
                </LayerTabPanel>
  
                <LayerTabPanel tab="popup" active={tab}>
                  {/* The two triggers sit ABOVE the content they
                      turn on, because "does a popup appear at all"
                      has to be answered before "what does it say",
                      and a reader who leaves both off should not
                      have to scroll a field list to find that out. */}
                  <div className="space-y-1.5 pb-3 text-sm">
                    <Toggle
                      Icon={MousePointerClick}
                      label={t('mapLayerPanel.toggles.clickShowsPopup')}
                      checked={layer.popup.enabled}
                      onChange={(v) =>
                        onPatch({
                          popup: { ...layer.popup, enabled: v },
                        })
                      }
                    />
                    <Toggle
                      Icon={Sparkles}
                      label={t('mapLayerPanel.toggles.popupOnHover')}
                      checked={layer.popup.showOnHover === true}
                      onChange={(v) =>
                        onPatch({
                          popup: { ...layer.popup, showOnHover: v },
                        })
                      }
                    />
                  </div>
                  <div className="border-t border-border pt-3">
                    <PopupEditor
                      value={layer.popup}
                      metadata={editorMetadata}
                      source={layer.source}
                      onChange={(popup) => onPatch({ popup })}
                    />
                  </div>
                </LayerTabPanel>

                {/* Everything a reader can DO with the layer, which
                    is not the same question as what a popup says.
                    These four lived at the bottom of the Popup tab,
                    below a field list long enough to hide them: a
                    layer's selectability and its searchability are
                    not popup settings and nobody would look there.
                    The layer's own data model already calls this
                    group `interactions`. */}
                <LayerTabPanel tab="expressions" active={tab}>
                  <ExpressionsEditor
                    layer={layer}
                    fieldNames={metadata.fields}
                    onChange={(expressions) => onPatch({ expressions })}
                  />
                </LayerTabPanel>

                <LayerTabPanel tab="interactions" active={tab}>
                  <div className="space-y-1.5 text-sm">
                    <Toggle
                      Icon={Sparkles}
                      label={t('mapLayerPanel.toggles.highlightOnHover')}
                      checked={layer.interactions.hoverHighlight}
                      onChange={(v) =>
                        onPatch({
                          interactions: {
                            ...layer.interactions,
                            hoverHighlight: v,
                          },
                        })
                      }
                    />
                    <Toggle
                      Icon={MousePointerClick}
                      label={t('mapLayerPanel.toggles.selectable')}
                      checked={layer.interactions.selectable !== false}
                      onChange={(v) =>
                        onPatch({
                          interactions: {
                            ...layer.interactions,
                            selectable: v,
                          },
                        })
                      }
                    />
                    {/* Per-map editability override for the field PWA.
                        The underlying data_layer's `editingEnabled`
                        flag still governs whether the layer is
                        editable at all; this toggle narrows further
                        so a single map can include a layer for
                        reference without offering it in the field
                        Add picker. Only shown for data-layer
                        sources where field editing is possible. */}
                    {layer.source.kind === 'data-layer' ? (
                      <Toggle
                        Icon={Pencil}
                        label={t('mapLayerPanel.toggles.editableInField')}
                        checked={layer.interactions.editingEnabled === true}
                        onChange={(v) =>
                          onPatch({
                            interactions: {
                              ...layer.interactions,
                              editingEnabled: v,
                            },
                          })
                        }
                      />
                    ) : null}
                    {editableNotes?.crews ? (
                      <p className="pl-6 text-2xs text-muted">{editableNotes.crews}</p>
                    ) : null}
                    {editableNotes?.other ? (
                      <p className="pl-6 text-2xs text-muted">{editableNotes.other}</p>
                    ) : null}
                  </div>
                  <div className="mt-3 border-t border-border pt-3">
                    <SearchConfig
                      value={layer.search}
                      metadata={metadata}
                      onChange={(search) => onPatch({ search })}
                    />
                  </div>
                  <p className="mt-2 text-2xs text-muted">
                    {t('mapLayerPanel.featureEditingHint')}
                  </p>
                </LayerTabPanel>
              </>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <li
      onDragOver={canEdit ? handleDragOver : undefined}
      onDragEnter={canEdit ? handleDragEnter : undefined}
      onDrop={canEdit ? handleDrop : undefined}
      className={`border-b border-border transition-colors last:border-0 ${
        dropTarget && !dragging ? 'bg-accent/5' : ''
      } ${dragging ? 'opacity-50' : ''}`}
    >
      <div className="flex items-center gap-1 px-1.5 py-2">
        {canEdit ? (
          <span
            draggable
            onDragStart={handleDragStart}
            onDragEnd={onDragEnd}
            aria-label={t('mapLayerPanel.dragToReorder')}
            className="inline-flex h-6 w-5 shrink-0 cursor-grab items-center justify-center text-muted hover:text-ink-1 active:cursor-grabbing"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </span>
        ) : (
          <span className="inline-block h-6 w-5 shrink-0" />
        )}
        {/* The settings now open in their own column rather than
            below the row, so this is a selection affordance, not a
            disclosure. It points RIGHT at the panel it opens. */}
        <button
          type="button"
          onClick={onSelect}
          aria-label={selected ? t('mapLayerPanel.settingsOpenAria') : t('mapLayerPanel.openSettingsAria')}
          aria-pressed={selected}
          className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-surface-2 ${
            selected ? 'text-accent' : 'text-muted'
          }`}
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
        {/* Visibility eye is meaningless for table-mode sublayers
            (#77): tables don't render on the map, so hiding them
            does nothing visible. Render a non-interactive spacer
            so the row layout stays aligned with non-table siblings
            but the affordance doesn't lie about being a control.
            Symbology slot below also hides for tables, for the
            same reason. */}
        {isTable ? (
          <span
            aria-hidden
            className="inline-flex h-6 w-6 shrink-0"
          />
        ) : (
          <button
            type="button"
            onClick={onToggle}
            aria-label={layer.visible ? t('mapLayerPanel.hideLayerAria') : t('mapLayerPanel.showLayerAria')}
            // Visibility is a session-local view preference, not a
            // config edit: anyone viewing the map (including share-
            // viewers and editor-runtime users) can hide layers they
            // don't want to see in their own session. Persistence is
            // gated separately by the parent's autosave (markDirty
            // skips when canEdit is false), so toggling on a view-
            // only map updates local state without firing a PATCH.
            // Matches AGO / Esri behavior: viewers can change what
            // they see, only authors can save it back.
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-2"
          >
            {layer.visible ? (
              <Eye className="h-3.5 w-3.5" />
            ) : (
              <EyeOff className="h-3.5 w-3.5 text-muted" />
            )}
          </button>
        )}

        {/* Symbology swatch (#311). Mirrors what MapCanvas paints
            on the map so users can scan the panel and know what
            color / shape each layer is at a glance. Hidden for
            tables since they have no rendered symbology. We pick
            the first geometry the metadata reports; categorical /
            class-break renderers handle their own multi-band visual
            inside LayerSwatch. */}
        {isPointCloud ? (
          /* Point clouds have no 2D symbology; a terrain glyph
             tells the user what kind of layer this is at a
             glance. */
          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
            <Mountain
              className={`h-3.5 w-3.5 ${layer.visible ? 'text-accent' : 'text-muted'}`}
            />
          </span>
        ) : isTileOverlay ? (
          /* #185: imagery glyph for tile layers. */
          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
            <ImageIcon
              className={`h-3.5 w-3.5 ${layer.visible ? 'text-accent' : 'text-muted'}`}
            />
          </span>
        ) : !isTable ? (
          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
            <LayerSwatch
              layer={layer}
              dimmed={!layer.visible}
              geometryType={
                metadata.geometryTypes && metadata.geometryTypes.size > 0
                  ? (Array.from(metadata.geometryTypes)[0] as
                      | 'point'
                      | 'line'
                      | 'polygon')
                  : undefined
              }
            />
          </span>
        ) : null}

        {editingTitle && canEdit ? (
          <input
            autoFocus
            type="text"
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => {
              const trimmed = titleDraft.trim();
              if (trimmed && trimmed !== layer.title) onPatch({ title: trimmed });
              else setTitleDraft(layer.title);
              setEditingTitle(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') {
                setTitleDraft(layer.title);
                setEditingTitle(false);
              }
            }}
            // Stop the click from bubbling to the row's expand
            // toggle so typing doesn't accidentally collapse.
            onClick={(e) => e.stopPropagation()}
            className="h-6 min-w-0 flex-1 rounded border border-border bg-surface-1 px-1.5 text-sm"
          />
        ) : (
          <div
            className="min-w-0 flex-1 cursor-pointer truncate text-sm"
            onClick={onSelect}
            onDoubleClick={() => canEdit && setEditingTitle(true)}
            title={
              canEdit
                ? t('mapLayerPanel.titleDoubleClickRename', { title: layer.title })
                : layer.title
            }
          >
            <span className={layer.visible ? 'text-ink-0' : 'text-muted'}>
              {layer.title}
            </span>
          </div>
        )}

        <div ref={menuRef} className="relative">
          <button
            type="button"
            onClick={() => {
              setMenuOpen((o) => !o);
              setMoveSubOpen(false);
            }}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={t('mapLayerPanel.layerActionsAria')}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink-1"
          >
            <MoreVertical className="h-3.5 w-3.5" />
          </button>
          {menuOpen ? (
            <div
              role="menu"
              className="absolute right-0 top-7 z-30 w-56 overflow-visible rounded-md border border-border bg-surface-1 text-xs shadow-overlay"
            >
              {/* Read-side actions: available to viewers AND
                  authors. (#311) */}
              {!isPointCloud && !isTileOverlay ? (
                <MenuItem
                  Icon={TableIcon}
                  label={t('mapLayerPanel.menu.openAttributeTable')}
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenAttributeTable();
                  }}
                />
              ) : null}
              {/* Everyday Analyze shortcuts for data_layer sources:
                  open the source item's guided form in a new tab so
                  unsaved map edits stay put. */}
              {dataLayerSource && !isTable && !isPointCloud && !isTileOverlay
                ? (
                  <>
                    {(
                      [
                        {
                          tool: 'buffer' as AnalyzeToolId,
                          Icon: CircleDashed,
                          label: t('mapLayerPanel.menu.analyzeBuffer'),
                        },
                        {
                          tool: 'centroid' as AnalyzeToolId,
                          Icon: Crosshair,
                          label: t('mapLayerPanel.menu.analyzeCentroid'),
                        },
                        {
                          tool: 'convex-hull' as AnalyzeToolId,
                          Icon: Pentagon,
                          label: t('mapLayerPanel.menu.analyzeConvexHull'),
                        },
                      ] as const
                    ).map(({ tool, Icon, label }) => (
                      <MenuItem
                        key={tool}
                        Icon={Icon}
                        label={label}
                        onClick={() => {
                          setMenuOpen(false);
                          window.open(
                            analyzeToolDeepLink(
                              dataLayerSource.itemId,
                              tool,
                              dataLayerSource.layerKey,
                            ),
                            '_blank',
                            'noopener,noreferrer',
                          );
                        }}
                      />
                    ))}
                  </>
                )
                : null}
              {/* Labels and zoom-to-extent are geometry-bound:
                  suppress them on table layers since they would
                  have no effect. (#73) Point clouds zoom via their
                  stamped WGS84 bbox instead of walking features. */}
              {!isTable && !isPointCloud && !isTileOverlay ? (
                <>
                  <MenuItem
                    Icon={Tag}
                    label={
                      layer.labels.enabled ? t('mapLayerPanel.menu.hideLabels') : t('mapLayerPanel.menu.showLabels')
                    }
                    onClick={() => {
                      setMenuOpen(false);
                      onPatch({
                        labels: {
                          ...layer.labels,
                          enabled: !layer.labels.enabled,
                        },
                      });
                    }}
                  />
                  <MenuItem
                    Icon={Focus}
                    label={t('mapLayerPanel.menu.zoomToExtent')}
                    onClick={() => {
                      setMenuOpen(false);
                      onZoomToExtent();
                    }}
                    disabled={
                      layerExtentUrl(layer.source, layer.filter) === null &&
                      (!metadata.featureCollection ||
                        metadata.featureCollection.features.length === 0)
                    }
                  />
                </>
              ) : null}
              {isPointCloud || isTileOverlay ? (
                /* Point clouds and tile layers zoom via their
                   stamped WGS84 coverage box instead of walking
                   features. */
                <>
                  <MenuItem
                    Icon={Focus}
                    label={t('mapLayerPanel.menu.zoomToExtent')}
                    onClick={() => {
                      setMenuOpen(false);
                      onZoomToExtent();
                    }}
                    disabled={
                      !(
                        (layer.source.kind === 'point-cloud' ||
                          layer.source.kind === 'tile') &&
                        layer.source.bboxWgs84
                      )
                    }
                  />
                  {/* #211: only offered when the item stamped a
                      preferred elevation layer at add time. The
                      wording is honest about what happens: one
                      terrain mesh per map, so this ensures the
                      layer's DEM is in the map's elevation stack
                      rather than pretending at per-layer terrain. */}
                  {canEdit &&
                  onUseLayerElevation &&
                  (layer.source.kind === 'point-cloud' ||
                    layer.source.kind === 'tile') &&
                  layer.source.preferredElevationItemId ? (
                    <MenuItem
                      Icon={Mountain}
                      label={t('mapLayerPanel.menu.useLayerElevation')}
                      onClick={() => {
                        setMenuOpen(false);
                        onUseLayerElevation();
                      }}
                    />
                  ) : null}
                </>
              ) : null}
              {/* Author-only actions: rename, move-to-group, remove.
                  Hidden for viewers since they can't persist
                  changes anyway. (#311) */}
              {canEdit ? (
                <>
                  <div className="border-t border-border" />
                  <MenuItem
                    Icon={Pencil}
                    label={t('mapLayerPanel.menu.rename')}
                    onClick={() => {
                      setMenuOpen(false);
                      setTitleDraft(layer.title);
                      setEditingTitle(true);
                    }}
                  />
                {/* Move to group: nested submenu, opened inline so
                    we don't need a floating-element library. List
                    the layer's existing parent at the top so the
                    user knows where they are; selecting a different
                    group calls the parent's reparent helper. */}
                <div className="border-t border-border">
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={moveSubOpen}
                    onClick={() => setMoveSubOpen((v) => !v)}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-surface-2"
                  >
                    <FolderPlus className="h-3.5 w-3.5 text-muted" />
                    <span className="flex-1">{t('mapLayerPanel.menu.moveToGroup')}</span>
                    <ChevronRight
                      className={`h-3.5 w-3.5 text-muted transition-transform ${
                        moveSubOpen ? 'rotate-90' : ''
                      }`}
                    />
                  </button>
                  {moveSubOpen ? (
                    <ul className="border-t border-border bg-surface-2/40">
                      {layer.groupId ? (
                        <li>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMenuOpen(false);
                              setMoveSubOpen(false);
                              onMoveToGroup(null);
                            }}
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-1 hover:bg-surface-2"
                          >
                            <FolderMinus className="h-3.5 w-3.5 text-muted" />
                            {t('mapLayerPanel.menu.topLevel')}
                          </button>
                        </li>
                      ) : null}
                      <li>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMenuOpen(false);
                            setMoveSubOpen(false);
                            onMoveToNewGroup();
                          }}
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-1 hover:bg-surface-2"
                        >
                          <Plus className="h-3.5 w-3.5 text-muted" />
                          {t('mapLayerPanel.menu.newGroup')}
                        </button>
                      </li>
                      {groupOptions.length > 0 ? (
                        <li className="border-t border-border" />
                      ) : null}
                      {groupOptions.map((g) => (
                        <li key={g.id}>
                          <button
                            type="button"
                            role="menuitem"
                            disabled={g.id === layer.groupId}
                            onClick={() => {
                              setMenuOpen(false);
                              setMoveSubOpen(false);
                              onMoveToGroup(g.id);
                            }}
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-1 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <Folder className="h-3.5 w-3.5 text-warn" />
                            <span className="truncate">{g.title}</span>
                            {g.id === layer.groupId ? (
                              <span className="ml-auto text-2xs uppercase tracking-wide text-muted">
                                {t('mapLayerPanel.menu.current')}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <MenuItem
                  Icon={Trash2}
                  label={t('mapLayerPanel.menu.remove')}
                  destructive
                  onClick={() => {
                    setMenuOpen(false);
                    onRemove();
                  }}
                />
                </>
              ) : null}
              </div>
            ) : null}
          </div>
      </div>

    </li>
  );
}

/**
 * #114: Scaled-symbology editor.  Lives below the base StyleEditor.
 * Each class carries its own MapLayerStyle + a zoom range; the
 * runtime composes a step expression so the right look paints at
 * the right zoom without forking the layer.
 *
 * Editor model is intentionally compact: list of classes, each
 * with label / min / max / colors (fill, stroke, line, point).
 * Authors who need more (icon swaps, widths, opacities) fall back
 * to the base style; expanding the per-class editor surface is a
 * future slice.
 */
function ScaledSymbologyEditor({
  layer,
  onPatch,
  currentZoom,
  geometryTypes,
}: {
  layer: MapLayer;
  onPatch: (patch: Partial<MapLayer>) => void;
  currentZoom: number;
  geometryTypes?: Set<GeometryFamily>;
}) {
  const t = useT();
  const classes = layer.scaledSymbology ?? [];
  function update(next: typeof classes): void {
    onPatch({
      scaledSymbology: next.length > 0 ? next : ([] as typeof classes),
    });
  }
  function addClass(): void {
    update([
      ...classes,
      {
        // Default new class to "above this zoom".  Author refines.
        minZoom: 14,
        style: structuredClone(layer.style),
        renderer: layer.renderer,
        label: t('mapLayerPanel.scaledSymbology.classDefault', { n: classes.length + 1 }),
      },
    ]);
  }
  function patchClass(
    idx: number,
    patch: Partial<NonNullable<typeof classes>[number]>,
  ): void {
    const next = classes.map((c, i) =>
      i === idx ? ({ ...c, ...patch } as typeof c) : c,
    );
    update(next);
  }
  function removeClass(idx: number): void {
    update(classes.filter((_, i) => i !== idx));
  }
  // Unknown geometry (still loading, failed, PostGIS Live) shows every
  // control, as StyleEditor does. An empty set hid all of them.
  const showAll = !geometryTypes || geometryTypes.size === 0;
  const hasPolygon = showAll || geometryTypes.has('polygon');
  const hasLine = showAll || geometryTypes.has('line');
  const hasPoint = showAll || geometryTypes.has('point');
  return (
    <div className="space-y-2 text-xs">
      <div className="flex items-center justify-between">
        <h3 className="text-2xs font-medium uppercase tracking-wide text-muted">
          {t('mapLayerPanel.scaledSymbology.title')}
          {classes.length > 0 ? (
            <span className="ml-1 normal-case text-muted">
              ({classes.length})
            </span>
          ) : null}
        </h3>
        <button
          type="button"
          onClick={addClass}
          data-help="scaled-symbology-add-button"
          className="inline-flex h-6 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2"
        >
          {t('mapLayerPanel.scaledSymbology.addClass')}
        </button>
      </div>
      {classes.length === 0 ? (
        <p className="text-2xs text-muted">
          {t('mapLayerPanel.scaledSymbology.emptyHint')}
        </p>
      ) : (
        <ul className="space-y-3">
          {classes.map((c, i) => {
            const label = c.label ?? t('mapLayerPanel.scaledSymbology.classDefault', { n: i + 1 });
            return (
              <li
                key={i}
                className="space-y-2 rounded-md border border-border bg-surface-1 p-2"
              >
                <div className="flex items-start gap-1">
                  <input
                    type="text"
                    value={label}
                    onChange={(e) => patchClass(i, { label: e.target.value })}
                    className="flex-1 rounded border border-border bg-surface-0 px-1.5 py-0.5 text-2xs focus:border-accent focus:outline-hidden"
                  />
                  <button
                    type="button"
                    onClick={() => removeClass(i)}
                    title={t('mapLayerPanel.scaledSymbology.removeClassTitle')}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2"
                  >
                    ×
                  </button>
                </div>
                {/* Zoom range uses the same dual-handle slider as
                    "Layer visible" / "Labels visible" above so the
                    author works with one consistent control across
                    every zoom-bounded surface. */}
                <ZoomRange
                  label={t('mapLayerPanel.scaledSymbology.visibleAt')}
                  minZoom={c.minZoom ?? null}
                  maxZoom={c.maxZoom ?? null}
                  currentZoom={currentZoom}
                  onMin={(z) => {
                    const next = { ...c };
                    if (z === null) delete next.minZoom;
                    else next.minZoom = z;
                    update(classes.map((x, j) => (j === i ? next : x)));
                  }}
                  onMax={(z) => {
                    const next = { ...c };
                    if (z === null) delete next.maxZoom;
                    else next.maxZoom = z;
                    update(classes.map((x, j) => (j === i ? next : x)));
                  }}
                />
                {/* Per-class symbology uses the SAME Color / Slider
                    controls as the main StyleEditor above so fill /
                    stroke / opacity / width pickers look identical
                    inside and outside a scale class. */}
                {hasPolygon ? (
                  <div className="grid grid-cols-2 gap-2">
                    <Color
                      label={t('mapLayerPanel.symbology.fill')}
                      value={c.style.polygon.fillColor}
                      onChange={(v) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            polygon: { ...c.style.polygon, fillColor: v },
                          },
                        })
                      }
                    />
                    <Slider
                      label={t('mapLayerPanel.symbology.fillOpacity')}
                      min={0}
                      max={1}
                      step={0.05}
                      value={c.style.polygon.fillOpacity}
                      onChange={(n) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            polygon: { ...c.style.polygon, fillOpacity: n },
                          },
                        })
                      }
                    />
                    <Color
                      label={t('mapLayerPanel.symbology.outline')}
                      value={c.style.polygon.strokeColor}
                      onChange={(v) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            polygon: { ...c.style.polygon, strokeColor: v },
                          },
                        })
                      }
                    />
                    <Slider
                      label={t('mapLayerPanel.symbology.outlineWidth')}
                      min={0}
                      max={8}
                      step={0.5}
                      value={c.style.polygon.strokeWidth}
                      onChange={(n) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            polygon: { ...c.style.polygon, strokeWidth: n },
                          },
                        })
                      }
                    />
                  </div>
                ) : null}
                {hasLine ? (
                  <div className="grid grid-cols-2 gap-2">
                    <Color
                      label={t('mapLayerPanel.symbology.color')}
                      value={c.style.line.color}
                      onChange={(v) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            line: { ...c.style.line, color: v },
                          },
                        })
                      }
                    />
                    <Slider
                      label={t('mapLayerPanel.symbology.width')}
                      min={0.5}
                      max={12}
                      step={0.5}
                      value={c.style.line.width}
                      onChange={(n) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            line: { ...c.style.line, width: n },
                          },
                        })
                      }
                    />
                  </div>
                ) : null}
                {hasPoint ? (
                  <div className="grid grid-cols-2 gap-2">
                    <Color
                      label={t('mapLayerPanel.symbology.fill')}
                      value={c.style.point.color}
                      onChange={(v) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            point: { ...c.style.point, color: v },
                          },
                        })
                      }
                    />
                    <Slider
                      label={t('mapLayerPanel.symbology.radius')}
                      min={2}
                      max={24}
                      step={1}
                      value={c.style.point.radius}
                      onChange={(n) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            point: { ...c.style.point, radius: n },
                          },
                        })
                      }
                    />
                    <Color
                      label={t('mapLayerPanel.symbology.outline')}
                      value={c.style.point.strokeColor}
                      onChange={(v) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            point: { ...c.style.point, strokeColor: v },
                          },
                        })
                      }
                    />
                    <Slider
                      label={t('mapLayerPanel.symbology.outlineWidth')}
                      min={0}
                      max={6}
                      step={0.5}
                      value={c.style.point.strokeWidth}
                      onChange={(n) =>
                        patchClass(i, {
                          style: {
                            ...c.style,
                            point: { ...c.style.point, strokeWidth: n },
                          },
                        })
                      }
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}


/**
 * Single item inside the per-layer kebab menu (#72). Thin wrapper
 * over a button so each menu row stays consistent on icon spacing,
 * hover state, and the destructive (red) variant for "Remove".
 */
function MenuItem({
  Icon,
  label,
  onClick,
  destructive,
  disabled,
}: {
  Icon: typeof Pencil;
  label: string;
  onClick: () => void;
  destructive?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className={`flex w-full items-center gap-2 px-3 py-2 text-left first:rounded-t-md last:rounded-b-md hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50 ${
        destructive
          ? 'text-danger hover:bg-danger/5 hover:text-danger'
          : 'text-ink-1'
      }`}
    >
      <Icon
        className={`h-3.5 w-3.5 shrink-0 ${
          destructive ? 'text-danger' : 'text-muted'
        }`}
      />
      <span className="flex-1 truncate">{label}</span>
    </button>
  );
}

/**
 * Per-layer search config. A layer is searchable once the owner ticks
 * the box and adds one or more fields; the map-level search bar then
 * walks this layer's cached feature collection for substring matches
 * against those fields.
 */
function SearchConfig({
  value,
  metadata,
  onChange,
}: {
  value: MapLayerSearch;
  metadata: LayerMetadata;
  onChange: (next: MapLayerSearch) => void;
}) {
  const t = useT();
  const fields = metadata.fields;
  function patch(p: Partial<MapLayerSearch>) {
    onChange({ ...value, ...p });
  }
  function addField(name: string) {
    if (!name || value.fields.includes(name)) return;
    patch({ fields: [...value.fields, name] });
  }
  function removeField(name: string) {
    patch({ fields: value.fields.filter((f) => f !== name) });
  }
  const unpicked = fields.filter((f) => !value.fields.includes(f));

  // Result-label preview uses the same synthesized sample row the
  // popup editor does so the author sees what the search-results
  // dropdown will show at runtime.  Falling back to a <field>
  // placeholder per column when no real feature is loaded yet
  // keeps the preview readable while typing.
  const sample = metadata.sampleProperties ?? (() => {
    const out: Record<string, unknown> = {};
    for (const f of fields) {
      out[f] = metadata.valuesByField[f]?.[0] ?? `<${f}>`;
    }
    return out;
  })();

  return (
    <div className="mt-3 border-t border-border pt-3">
      <label className="mb-2 flex cursor-pointer items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={value.enabled}
          onChange={(e) => patch({ enabled: e.target.checked })}
          className="h-3.5 w-3.5 rounded border-border text-accent focus:ring-accent/30"
        />
        <Search className="h-3.5 w-3.5 text-muted" />
        <span className="text-ink-1">{t('mapLayerPanel.search.searchable')}</span>
      </label>
      {value.enabled ? (
        <div className="space-y-2 rounded-md border border-border bg-surface-1 p-2">
          <div>
            <div className="mb-1 text-2xs uppercase tracking-wide text-muted">
              {t('mapLayerPanel.search.fieldsToSearch')}
            </div>
            {value.fields.length === 0 ? (
              <p className="text-2xs text-muted">
                {t('mapLayerPanel.search.pickOneField')}
              </p>
            ) : (
              <ul className="flex flex-wrap gap-1">
                {value.fields.map((f) => (
                  <li
                    key={f}
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-2xs"
                  >
                    <span className="font-medium">{f}</span>
                    <button
                      type="button"
                      onClick={() => removeField(f)}
                      aria-label={t('mapLayerPanel.search.removeFieldAria', { field: f })}
                      className="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted hover:text-danger"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {fields.length > 0 ? (
              <select
                value=""
                onChange={(e) => {
                  addField(e.target.value);
                  e.target.value = '';
                }}
                disabled={unpicked.length === 0}
                className="mt-2 h-7 w-full rounded border border-border bg-surface-1 px-2 text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30 disabled:opacity-50"
              >
                <option value="">
                  {unpicked.length === 0 ? t('mapLayerPanel.search.allFieldsAdded') : t('mapLayerPanel.search.addField')}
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
                className="mt-2 h-7 w-full rounded border border-border bg-surface-1 px-2 text-2xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
              />
            )}
          </div>
          <div>
            <div className="mb-1 text-2xs uppercase tracking-wide text-muted">
              {t('mapLayerPanel.search.resultLabelOptional')}
            </div>
            <TemplateInput
              value={value.labelTemplate}
              onChange={(next) => patch({ labelTemplate: next })}
              fields={fields}
              labels={metadata.fieldLabels}
              sampleProperties={sample}
              placeholder={t('fieldChips.placeholder')}
            />
            <p className="mt-1 text-2xs text-muted">
              {t('mapLayerPanel.search.resultLabelGrammar')}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Toggle({
  Icon,
  label,
  checked,
  onChange,
}: {
  Icon: typeof Eye;
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-3.5 w-3.5 rounded border-border text-accent focus:ring-accent/30"
      />
      <Icon className="h-3.5 w-3.5 text-muted" />
      <span className="text-ink-1">{label}</span>
    </label>
  );
}

/**
 * Scale controls: per-layer zoom-range visibility for features and
 * labels, plus an opt-out for the default icon/circle auto-scaling.
 * Ranges are inclusive and expressed in MapLibre zoom units (0 = world,
 * 22 = street). The slider reads cartographically from large scale on
 * the left (zoomed-in / building) to small scale on the right (zoomed-
 * out / world), mirroring how scale ranges are typically written
 * ("1:500 – 1:500,000"). A small tick tracks the current camera zoom
 * so authors can see whether their bounds bracket the live view.
 */
function ScaleEditor({
  value,
  currentZoom,
  onChange,
  /**
   * Which of the two ranges to draw.
   *
   * Both live on the same `scale` object, but they answer to
   * different tabs: how far out the LAYER draws is a style question,
   * how far out its LABELS draw is a labels question, and that is
   * where an author goes looking for it. One component with a
   * selector rather than two, because they share the slider, the
   * patch helper and the current-zoom tick.
   */
  show = 'all',
}: {
  value: MapLayerScale;
  currentZoom: number;
  onChange: (next: MapLayerScale) => void;
  show?: 'all' | 'layer' | 'labels';
}) {
  const t = useT();
  function patch(p: Partial<MapLayerScale>) {
    onChange({ ...value, ...p });
  }

  if (show === 'labels') {
    return (
      <ZoomRange
        label={t('mapLayerPanel.scale.labelsVisible')}
        minZoom={value.labelsMinZoom}
        maxZoom={value.labelsMaxZoom}
        currentZoom={currentZoom}
        onMin={(z) => patch({ labelsMinZoom: z })}
        onMax={(z) => patch({ labelsMaxZoom: z })}
      />
    );
  }

  return (
    <div className="space-y-3 text-sm">
      <ZoomRange
        label={t('mapLayerPanel.scale.layerVisible')}
        minZoom={value.minZoom}
        maxZoom={value.maxZoom}
        currentZoom={currentZoom}
        onMin={(z) => patch({ minZoom: z })}
        onMax={(z) => patch({ maxZoom: z })}
      />
      {show === 'all' ? (
        <ZoomRange
          label={t('mapLayerPanel.scale.labelsVisible')}
          minZoom={value.labelsMinZoom}
          maxZoom={value.labelsMaxZoom}
          currentZoom={currentZoom}
          onMin={(z) => patch({ labelsMinZoom: z })}
          onMax={(z) => patch({ labelsMaxZoom: z })}
        />
      ) : null}
      <label className="flex cursor-pointer items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={value.scaleWithZoom !== false}
          onChange={(e) => patch({ scaleWithZoom: e.target.checked })}
          className="h-3.5 w-3.5 rounded border-border text-accent focus:ring-accent/30"
        />
        <span className="text-ink-1">{t('mapLayerPanel.scale.scaleIconsWithZoom')}</span>
      </label>
      <p className="text-2xs text-muted">
        {t('mapLayerPanel.scale.scaleIconsHint')}
      </p>
    </div>
  );
}

function ZoomRange({
  label,
  minZoom,
  maxZoom,
  currentZoom,
  onMin,
  onMax,
}: {
  label: string;
  minZoom: number | null;
  maxZoom: number | null;
  currentZoom: number;
  onMin: (z: number | null) => void;
  onMax: (z: number | null) => void;
}) {
  const t = useT();
  // Clamp nullable bounds to the slider range for positioning. Storing
  // null when a thumb rests on the extreme keeps the persisted map's
  // intent clear: "no minimum" vs. "minimum happens to be zero".
  const minV = minZoom ?? ZOOM_MIN;
  const maxV = maxZoom ?? ZOOM_MAX;
  const span = ZOOM_MAX - ZOOM_MIN;
  // The slider reads right-to-left in zoom terms (left = zoomed-in =
  // large scale, right = zoomed-out = small scale). We reverse the
  // position math so a higher zoom value sits further to the left.
  const posOf = (z: number) => ((ZOOM_MAX - z) / span) * 100;
  const pctCurrent = Math.max(0, Math.min(100, posOf(currentZoom)));
  const leftEdge = posOf(maxV); // zoomed-in thumb: on the left
  const rightEdge = posOf(minV); // zoomed-out thumb: on the right
  // Mirror MapLibre exactly: minzoom is inclusive, maxzoom is
  // exclusive (the layer is hidden *at* maxzoom and above). Using the
  // same comparison the renderer uses keeps the tick's color honest
  // even near the thumbs, where raw position alone can mislead.
  const inRange =
    (minZoom == null || currentZoom >= minZoom) &&
    (maxZoom == null || currentZoom < maxZoom);

  return (
    <div className="rounded-md border border-border bg-surface-1 p-2">
      <div className="mb-2 flex items-center justify-between text-2xs uppercase tracking-wide text-muted">
        <span>{label}</span>
        <span className="tabular-nums normal-case tracking-normal text-muted">
          {maxZoom == null ? t('mapLayerPanel.scale.zoomAny') : `z${maxZoom}`}
          {'  –  '}
          {minZoom == null ? t('mapLayerPanel.scale.zoomAny') : `z${minZoom}`}
        </span>
      </div>
      <div className="gg-dual-range">
        <div className="gg-dual-range__track" />
        <div
          className="gg-dual-range__fill"
          style={{ left: `${leftEdge}%`, right: `${100 - rightEdge}%` }}
        />
        {/* Current camera-zoom indicator. Sits above the track so both
            thumbs still overlap it. Colored by real in-range status so
            a tick nudged just past a thumb doesn't fool the eye into
            thinking the layer is drawn when it isn't. */}
        <div
          className={
            'gg-dual-range__now ' +
            (inRange
              ? 'gg-dual-range__now--in'
              : 'gg-dual-range__now--out')
          }
          style={{ left: `${pctCurrent}%` }}
          aria-hidden="true"
          title={t('mapLayerPanel.scale.currentZoomTitle', {
            zoom: currentZoom.toFixed(1),
            scale: zoomToScaleLabel(currentZoom),
            status: inRange
              ? t('mapLayerPanel.scale.inRange')
              : t('mapLayerPanel.scale.outsideRange'),
          })}
        />
        {/* Left thumb controls the zoomed-in (max) side. RTL on the
            input flips its native direction so dragging right lowers
            the max zoom. We also clamp against the other bound. */}
        <input
          type="range"
          dir="rtl"
          min={ZOOM_MIN}
          max={ZOOM_MAX}
          step={1}
          value={maxV}
          onChange={(e) => {
            let n = Number(e.target.value);
            if (n < minV) n = minV;
            onMax(n === ZOOM_MAX ? null : n);
          }}
          aria-label={t('mapLayerPanel.scale.maxZoomAria', { label })}
          className="gg-dual-range__input"
        />
        {/* Right thumb controls the zoomed-out (min) side. Same RTL
            trick so its drag direction matches the reversed axis. */}
        <input
          type="range"
          dir="rtl"
          min={ZOOM_MIN}
          max={ZOOM_MAX}
          step={1}
          value={minV}
          onChange={(e) => {
            let n = Number(e.target.value);
            if (n > maxV) n = maxV;
            onMin(n === ZOOM_MIN ? null : n);
          }}
          aria-label={t('mapLayerPanel.scale.minZoomAria', { label })}
          className="gg-dual-range__input"
        />
      </div>
      <div className="mt-1 flex items-center justify-between text-2xs text-muted">
        {/* Left label describes the zoomed-in end: large scale.
            Right label the zoomed-out end: small scale. */}
        <span className="tabular-nums">
          {maxZoom == null ? t('mapLayerPanel.scale.building') : zoomToScaleLabel(maxZoom)}
        </span>
        <span className="tabular-nums">
          {minZoom == null ? t('mapLayerPanel.scale.world') : zoomToScaleLabel(minZoom)}
        </span>
      </div>
    </div>
  );
}

/**
 * Zoom to an equator scale denominator, as a hint for people who
 * think in 1:N. Same 512 px tile math as everything else (see
 * lib/web-mercator.ts).
 */
function zoomToScaleLabel(zoom: number): string {
  const denom = scaleDenominator(0, zoom);
  if (denom >= 1_000_000) return `1:${Math.round(denom / 1_000_000)}M`;
  if (denom >= 1_000) return `1:${Math.round(denom / 1_000)}k`;
  return `1:${Math.round(denom)}`;
}

// ---------------------------------------------------------------------------
// GroupHeaderRow: tiny row used for group-layer headers in the panel (#46).
// Plain title + visibility toggle + opacity slider + remove. Cascades
// through the layer-panel's group helpers so toggling the header
// flips every child's visible/opacity, and remove drops the header
// + every child in one shot.
// ---------------------------------------------------------------------------

interface GroupHeaderRowProps {
  layer: MapLayer;
  /** Index in the layers array. Sets the drag-payload value so the
   *  parent panel can move the group + descendants on drop. */
  index: number;
  childCount: number;
  canEdit: boolean;
  /** Current camera zoom; mirrored from LayerRow so the group's
   *  scale slider can render the same "you are here" tick. (#69) */
  currentZoom: number;
  /** True when the user is mid-drag on this group header. The row
   *  goes opacity-50 to telegraph the dragged state, matching the
   *  visual treatment LayerRow uses. */
  dragging: boolean;
  /** Set on dragstart so the parent's dragFrom state tracks which
   *  row is being moved. Pairs with the existing onDrop on sibling
   *  rows + onDropOnHeader on group headers. */
  onDragStart: () => void;
  /** Clear the parent's dragFrom / dragOver state. */
  onDragEnd: () => void;
  onToggle: () => void;
  onOpacity: (n: number) => void;
  onRemove: () => void;
  onRename: (title: string) => void;
  /** Generic patch the way LayerRow has it. Used today for the scale
   *  field; future per-group settings ride on the same channel
   *  without the parent component growing more callbacks. (#69) */
  onPatch: (patch: Partial<MapLayer>) => void;
  /** Ungroup (#48): drop the header, keep children as top-level. */
  onUngroup: () => void;
  /** Drop a dragged layer onto the header to park it as the first
   *  child of this group (#48). Receives the source row index;
   *  payload is the same DRAG_MIME the row drag uses. */
  onDropOnHeader: (sourceIdx: number) => void;
}

function GroupHeaderRow({
  layer,
  index,
  childCount,
  canEdit,
  currentZoom,
  dragging,
  onDragStart,
  onDragEnd,
  onToggle,
  onOpacity,
  onRemove,
  onRename,
  onPatch,
  onUngroup,
  onDropOnHeader,
}: GroupHeaderRowProps) {
  const t = useT();
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(layer.title);
  const [dragOverHeader, setDragOverHeader] = useState(false);
  // Group rows are collapsed by default to keep the panel scannable.
  // Click the chevron to expand the inline scale-range editor (#69).
  const [scaleOpen, setScaleOpen] = useState(false);
  return (
    <li
      className={`border-b border-border bg-warn/5 px-2 py-1.5 transition-colors ${
        dragOverHeader ? 'ring-1 ring-warn ring-inset' : ''
      } ${dragging ? 'opacity-50' : ''}`}
      onDragOver={
        canEdit
          ? (e) => {
              const types = Array.from(e.dataTransfer.types);
              if (!types.includes(DRAG_MIME)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (!dragOverHeader) setDragOverHeader(true);
            }
          : undefined
      }
      onDragLeave={canEdit ? () => setDragOverHeader(false) : undefined}
      onDrop={
        canEdit
          ? (e) => {
              const raw = e.dataTransfer.getData(DRAG_MIME);
              if (!raw) return;
              const sourceIdx = Number(raw);
              if (Number.isNaN(sourceIdx)) return;
              e.preventDefault();
              setDragOverHeader(false);
              onDropOnHeader(sourceIdx);
            }
          : undefined
      }
    >
      <div className="flex items-center gap-2">
        {/* Drag-source handle. Mirrors LayerRow's pattern: a tiny
            GripVertical span with draggable, onDragStart that sets
            DRAG_MIME with this group's index. The same drop targets
            (other rows + other group headers) handle a group as
            source. moveAndRegroup splices the header, then rewrites
            the array in tree order so its children move with it in
            the map's draw order too, not only in this list. */}
        {canEdit ? (
          <span
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_MIME, String(index));
              e.dataTransfer.effectAllowed = 'move';
              onDragStart();
            }}
            onDragEnd={onDragEnd}
            aria-label={t('mapLayerPanel.group.dragAria')}
            className="inline-flex h-6 w-5 shrink-0 cursor-grab items-center justify-center text-warn hover:text-warn active:cursor-grabbing"
            title={t('mapLayerPanel.group.dragTitle')}
          >
            <GripVertical className="h-3.5 w-3.5" />
          </span>
        ) : (
          <span className="inline-block h-6 w-5 shrink-0" />
        )}
        <button
          type="button"
          onClick={onToggle}
          aria-label={layer.visible ? t('mapLayerPanel.group.hideAria') : t('mapLayerPanel.group.showAria')}
          className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink-1"
          title={t('mapLayerPanel.group.toggleTitle')}
        >
          {layer.visible ? (
            <Eye className="h-3.5 w-3.5" />
          ) : (
            <EyeOff className="h-3.5 w-3.5" />
          )}
        </button>
        {editingTitle && canEdit ? (
          <input
            autoFocus
            type="text"
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => {
              const trimmed = titleDraft.trim();
              if (trimmed && trimmed !== layer.title) onRename(trimmed);
              setEditingTitle(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') {
                setTitleDraft(layer.title);
                setEditingTitle(false);
              }
            }}
            className="h-6 flex-1 rounded border border-border bg-surface-1 px-1.5 text-xs"
          />
        ) : (
          <button
            type="button"
            onClick={() => canEdit && setEditingTitle(true)}
            className="flex flex-1 items-center gap-1.5 truncate text-left text-xs font-semibold uppercase tracking-wide text-warn hover:text-warn"
            title={canEdit ? t('mapLayerPanel.group.clickToRename') : layer.title}
          >
            <Folder className="h-3.5 w-3.5 shrink-0 text-warn" />
            <span className="truncate">{layer.title}</span>
            <span className="ml-1 shrink-0 rounded-full bg-warn/20 px-1.5 text-2xs font-medium text-warn">
              {childCount}
            </span>
          </button>
        )}
        {canEdit ? (
          <>
            <button
              type="button"
              onClick={onUngroup}
              aria-label={t('mapLayerPanel.group.ungroupAria')}
              title={t('mapLayerPanel.group.ungroupTitle')}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink-1"
            >
              <FolderMinus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onRemove}
              aria-label={t('mapLayerPanel.group.removeAria')}
              title={t('mapLayerPanel.group.removeTitle')}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-danger/5 hover:text-danger"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </>
        ) : null}
      </div>
      {canEdit ? (
        <div className="mt-1 flex items-center gap-2 px-1">
          <span className="text-2xs uppercase tracking-wide text-muted">
            {t('mapLayerPanel.opacity')}
          </span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={layer.opacity}
            onChange={(e) => onOpacity(Number(e.target.value))}
            className="h-1 flex-1"
          />
          <span className="text-2xs tabular-nums text-muted">
            {Math.round(layer.opacity * 100)}%
          </span>
        </div>
      ) : null}
      {/* Group-level scale range (#69). Same editor as a leaf, but
          parented to the group header. The canvas intersects this
          range with each child layer's own range at render time, so
          a group acts as a soft floor and ceiling for everything
          inside. Collapsed by default to keep the row tidy. */}
      {canEdit ? (
        <div className="mt-1">
          <button
            type="button"
            onClick={() => setScaleOpen((v) => !v)}
            aria-expanded={scaleOpen}
            className="flex w-full items-center gap-1.5 rounded px-1 py-1 text-2xs font-medium uppercase tracking-wide text-muted hover:bg-warn/15 hover:text-warn"
          >
            {scaleOpen ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            <Telescope className="h-3 w-3" />
            {t('mapLayerPanel.group.scale')}
          </button>
          {scaleOpen ? (
            <div className="rounded border border-warn/25 bg-surface-1/70 px-2 py-2">
              <ScaleEditor
                value={layer.scale ?? DEFAULT_LAYER_SCALE}
                currentZoom={currentZoom}
                onChange={(scale) => onPatch({ scale })}
              />
              <p className="mt-2 text-2xs text-muted">
                {t('mapLayerPanel.group.scaleHint')}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}