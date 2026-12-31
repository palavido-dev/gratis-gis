// SPDX-License-Identifier: AGPL-3.0-or-later
import type { LayerRule } from './layer-rules';
/**
 * Canonical shape stored in an Item's dataJson when `type = 'data_layer'`.
 *
 * Two storage strategies exist:
 *
 * **v1**: inline GeoJSON in `item.data.data`. Works for demos and small
 * datasets; hard cap around 25 MB upload / a few MB parsed JSON.
 *
 * **v2**: PostGIS table per item. `item.data` holds only metadata
 * (field schema, feature count, bbox, updatedAt). The actual geometry
 * and properties live in a table named `fs_<uuid_no_dashes>` in the
 * database. `GET /api/items/:id/geojson` streams from PostGIS with
 * optional `?bbox` and `?at` query parameters. Individual feature
 * CRUD (append, update, delete, history) lives at
 * `GET|POST|PATCH|DELETE /api/items/:id/features[/:fid]`.
 */

import type { ISODateString } from './ids';
import type { LayerTileSettings } from './tile-settings';

/**
 * Authoritative column types. Keep synced with the form-schema package.
 *
 * `multi_select` is the array variant: the field's value is an array of
 * pick-list codes (e.g. `["salamander", "frog"]`) rather than a single
 * scalar. Storage stays jsonb so containment queries (`@> '["frog"]'`)
 * hit the GIN index on observation.attrs without any per-field column
 * provisioning. A multi_select field MUST carry a `domain` of type
 * coded-value or coded-value-ref; the codes inside the array reference
 * that pick list. Renderers, validators, and the form-schema converter
 * branch on this type to handle the array shape (vs the scalar shape
 * that `string` / `number` / `boolean` / `date` carry). AGO stores the
 * same data as a comma-separated string in a single text field; we
 * keep the native array internally and serialize to CSV at export
 * boundaries for AGO round-trip (#107 / #108).
 */
export type FeatureFieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'multi_select';

/**
 * Optional value-constraint on a field, modelled after Esri's "domain":
 *
 * - `coded-value` restricts inputs to a small, authoritative list of
 *   allowed code/label pairs. The CODE is persisted, the LABEL is what
 *   the UI shows. Codes must match the field's type (strings for a
 *   string field, numbers for a number field).
 * - `coded-value-ref` references a shared pick_list item. The referenced
 *   item's entries are resolved at read time, so a single authoritative
 *   list can back many fields across many feature services. Renaming or
 *   extending the shared list propagates without touching each field.
 * - `range` restricts a numeric field to a min/max inclusive range.
 *   Not yet rendered in the builder UI; the shape is pinned here so the
 *   data model doesn't change when range support ships.
 */
export type FieldDomain =
  | {
      type: 'coded-value';
      values: Array<{ code: string | number; label: string }>;
      /**
       * Set when the list was built from the values a text field already held (attribute table >
       * Convert to pick list). The field apps may still hold an older copy of the form with a plain
       * text box, so a record from a phone whose value is not on the list is accepted and flagged for
       * review instead of refused; one that matches an entry apart from case or extra spaces is stored
       * with the entry's spelling. Writes from the portal still need a value from the list.
       */
      fromValues?: boolean;
    }
  | {
      type: 'coded-value-ref';
      /** UUID of a `pick_list` item in the same org. */
      pickListItemId: string;
    }
  | {
      type: 'range';
      min: number;
      max: number;
    };

/**
 * Optional storage hints attached to a field. None of these are
 * required. They let authors capture Esri-style declarations (field
 * widths, integer vs decimal) that come in handy when exporting to
 * shapefile / File GDB. Layer data is stored as JSON, so no column type
 * enforces them; `feature.validate` enforces what it enforces:
 *
 *   - `maxLength` on a string field: longer text is refused.
 *   - `numberKind: 'integer'`: a value with a fraction is refused.
 *   - `precision` and `scale` on a decimal field, when both are declared:
 *     a typed value with too many digits is refused, never rounded. A
 *     computed value (calculated answer, Calculate Field) is rounded to
 *     the scale.
 */
export interface FeatureFieldStorage {
  /** Cap on string length in characters. Leave unset for unlimited. */
  maxLength?: number;
  /** Number storage class. Default: 'decimal'. */
  numberKind?: 'integer' | 'decimal';
  /** Total digits (NUMERIC precision). */
  precision?: number;
  /** Digits after the decimal point (NUMERIC scale). */
  scale?: number;
  /**
   * Date fields only. When true the field also holds a time of day:
   * the value is ISO 8601 with a UTC offset ("2026-12-06T14:40:00-05:00"),
   * and every app shows it in the viewer's own time zone. A date-only
   * value already stored on the field stays valid and means "that day,
   * no time". Unset or false keeps the field a plain date.
   */
  withTime?: boolean;
}

/**
 * How a number field is shown to people (popups, tables). Display only:
 * the stored value is never rounded or changed. Unset means the value
 * shows as stored, with the viewer's language for the decimal mark.
 */
export interface FeatureFieldDisplay {
  /** Fixed decimal places shown (0 to 10). Unset shows the value as stored. */
  decimals?: number;
  /** Thousands separator, in the viewer's language. Off unless set. */
  grouping?: boolean;
}

export interface FeatureField {
  name: string;
  type: FeatureFieldType;
  /** UI-facing display name; falls back to `name` if blank. */
  label: string;
  nullable: boolean;
  /** Optional pick list or numeric range constraint. */
  domain?: FieldDomain;
  /** Optional storage hints (length, number kind, precision). */
  storage?: FeatureFieldStorage;
  /** Optional display format for number fields (decimals, thousands separator). */
  display?: FeatureFieldDisplay;
  /**
   * When true, the portal ensures a btree index on the underlying
   * PostGIS column when the layer is provisioned (#23 explicit
   * half). Picks up filter and equality queries the most common
   * UI surfaces fire (attribute table search, popup-driven feature
   * lookup, the items-list `q` text filter when it grows
   * cross-feature). Defaults to false; the layer author opts in.
   */
  searchable?: boolean;
}

/**
 * Provenance of the data currently on a feature-service item. Stamped
 * when features are uploaded or bulk-replaced so authors can see at a
 * glance what the dataset was built from. Absent on items whose data
 * was inlined by hand or created before the field was added: the UI
 * renders "Source not recorded" in that case rather than fabricating
 * a value.
 */
export interface DataLayerSource {
  /** Original filename uploaded by the user, if any. */
  fileName?: string;
  /** Canonical source format. 'manual' covers paste-GeoJSON + builder
   *  seeded schemas; 'api' covers non-UI replace calls. */
  format:
    | 'geojson'
    | 'geoparquet'
    | 'kml'
    | 'kmz'
    | 'shapefile'
    | 'gdb'
    | 'xlsx'
    | 'csv'
    | 'manual'
    | 'api';
  /** Size of the original upload in bytes; optional for non-file sources. */
  sizeBytes?: number;
  /** When the current data landed on the item. Absent on sample and legacy layers. */
  importedAt?: ISODateString;
  /** UserId who ran the import. Absent on sample and legacy layers. */
  importedBy?: string;
  /**
   * Older form of `DataLayerSublayer.copyPoint`, written after the import committed. Read as a fallback for
   * layers copied before copyPoint existed; new copies no longer write it.
   */
  copySyncVersion?: number;
  /** When that copy committed (ISO time). A guarded replace counts edits made after it. */
  copiedAt?: string;
  /** Per-format note (e.g. 'first sheet', 'driver: ESRI File Geodatabase'). */
  note?: string;
  /**
   * The spatial reference of the source file BEFORE we reprojected
   * to EPSG:4326 on ingest. Format: "authName:authCode" (e.g.
   * "EPSG:26911"). Null means the source had no declared SRS so
   * we assumed it was already 4326. Storage is always 4326 in the
   * portal regardless of what the source was.
   */
  sourceSrs?: string | null;
}

/** v1: inline GeoJSON storage. */
export interface DataLayerDataV1 {
  version: 1;
  storageType?: never;
  fields: FeatureField[];
  data: {
    type: 'FeatureCollection';
    features: Array<{
      type: 'Feature';
      geometry: unknown;
      properties: Record<string, unknown>;
    }>;
  };
  updatedAt?: ISODateString;
  source?: DataLayerSource;
}

/** v2: PostGIS-backed storage. `data.data` is absent; features live in the DB. */
export interface DataLayerDataV2 {
  version: 2;
  storageType: 'postgis';
  fields: FeatureField[];
  featureCount: number;
  /** [minX, minY, maxX, maxY] in EPSG:4326. Null when the table is empty. */
  bbox: [number, number, number, number] | null;
  updatedAt?: ISODateString;
  source?: DataLayerSource;
}

/**
 * v3: multi-layer feature service (like an ArcGIS DataLayer).
 *
 * One item contains an ordered list of "layers". A layer with a
 * geometry type is a spatial layer and gets a PostGIS table; a layer
 * with `geometryType: null` is an attribute-only "table" (think
 * related inspection records, comments, etc.).
 *
 * Each layer has its own schema, editing toggle, attachments toggle,
 * and may participate in zero or more parent/child relationships with
 * other layers in the same item.
 *
 * Persistence:
 * - There are no per-layer tables. Every read and write goes through
 *   the append-only `observation` table, keyed by the engine scope
 *   `data_layer:<itemId>:<layerId>` (see `dataLayerScope` in
 *   apps/portal-api/src/engine/data-layer.ts, the only place that
 *   string should be constructed).
 * - Per-layer feature CRUD lives at `/items/:id/layers/:layerId/features`.
 * - Relationships are carried by the child layer's `parentFkColumn`
 *   attribute holding the parent's global_id UUID.
 *
 * This block used to describe a "Phase C: not yet wired" plan for a
 * PostGIS table per layer named `fs_<itemIdNoDashes>_<layerId>`. The
 * observation-log pivot made that phase unnecessary rather than
 * finishing it, and the note outlived the plan. No such table has
 * ever existed for a v3 layer; the `fs_<itemIdNoDashes>` form is real
 * but belongs to v2 items only.
 */
export type LayerGeometryType = 'point' | 'line' | 'polygon' | null;

/** See `DataLayerSublayer.onParentDelete`. */
export type RelatedParentDeleteRule = 'block' | 'delete' | 'keep';

export interface DataLayerSublayer {
  /** Stable within the item. Used in API paths and observation scopes. */
  id: string;
  /** Display name: what appears in the legend and layer list. */
  label: string;
  /** Machine-friendly slug; defaults to a sanitized `label`. */
  name: string;
  /** null = attribute-only "related table". */
  geometryType: LayerGeometryType;
  fields: FeatureField[];
  /** Does the viewer allow in-place feature edits? */
  editingEnabled: boolean;
  /**
   * Layer rules (attribute rules): calculations, constraints and
   * parent links that run on every write to this layer, on the server
   * and on the devices. Absent means none. See layer-rules.ts. Only
   * the item's owner or an org admin can change them.
   */
  rules?: LayerRule[];
  /**
   * Layer-level row-access baseline (#41). 'all-rows' (default,
   * legacy behaviour) lets every editor see / edit every row in the
   * layer. 'own-rows-only' makes every share behave as if its
   * rowScope were 'own'; per-share rowScope='own' can tighten
   * further but never loosen. Owner / admin / item-public callers
   * always see everything regardless. Useful for inspection layers
   * where every editor (no matter how shared) should only touch
   * their own rows. Optional with 'all-rows' semantics when absent
   * so existing layers keep working unchanged.
   */
  editingPolicy?: 'all-rows' | 'own-rows-only';
  /**
   * Whether connected AI assistants may PLAN edits of this layer's data
   * (a person still approves every plan). Absent or 'off' means no. Only
   * the item's owner or an org admin can change it, so an editor cannot
   * open a layer to assistants that its owner closed.
   */
  assistantEdit?: 'off' | 'review';
  /**
   * Optional vector tile settings (fields carried, zoom range, feature
   * cap, browser cache age). Absent keeps the server defaults. See
   * tile-settings.ts for the bounds; the API validates on save.
   */
  tiles?: LayerTileSettings;
  /** Should features in this layer carry attachments (photos, docs)?
   *  Backend support is Phase E; the flag is stored today so Phase B
   *  UIs can read/write it without a second migration. */
  attachmentsEnabled: boolean;
  /** Optional: which layers in THIS item reference this layer as a parent. */
  childLayerIds?: string[];
  /** Optional: if this layer is a child of another in-item layer. */
  parentLayerId?: string;
  /** Column on this layer's table holding the parent's global_id. */
  parentFkColumn?: string;
  /**
   * Related tables only: what ONE record of this layer is called,
   * singular ("Sampling visit", "Lithic raw material"). The field apps
   * build their action labels from it ("Add sampling visit"), so no
   * label ever says a fixed word like "visit". Absent means the
   * layer's label. See related-records.ts.
   */
  recordName?: string;
  /**
   * Related tables only: what happens to this layer's records when
   * their parent feature is deleted. 'delete' (the default) retires
   * them with the parent, once the request confirms it with
   * `deleteRelated: true` (clients ask the person first, naming the
   * count); 'block' refuses the delete while any exist; 'keep' leaves
   * them, no longer linked.
   */
  onParentDelete?: RelatedParentDeleteRule;
  /** Related tables only: field to order the parent's list by, newest
   *  (largest) first. Absent means each record's created time. */
  relatedSortField?: string;
  /** Related tables only: field shown as the parent's "Last: ..." line
   *  and beside each listed record. Optional. */
  relatedSummaryField?: string;
  /** Per-layer feature counts / bbox, populated after ingest. */
  featureCount?: number;
  bbox?: [number, number, number, number] | null;
  updatedAt?: ISODateString;
  /**
   * Monotonic write-batch counter for field / QGIS delta sync.
   * Bumped on every accepted create / update / delete batch; stamped
   * onto each written observation so `GET .../delta?since=N` can
   * return O(changes) instead of a full GeoJSON pull. Absent means 0.
   */
  syncVersion?: number;
  /**
   * Recent sync conflicts (losing-side edits) kept on the layer so a
   * field crew can reopen them after a 409. Capped server-side; oldest
   * drop first. Mergin-shaped recoverability without a second store.
   */
  syncConflicts?: SyncConflictArtifact[];
  /**
   * Where a replace import left the layer, written in the same transaction as the import's own commit so
   * it cannot be missing for a copy that exists. A guarded replace compares the layer with it to tell
   * whether anyone edited the copy since. Absent on a layer no replace import has made.
   */
  copyPoint?: DataLayerCopyPoint;
  /** Where the layer stands in a move to GratisGIS. Server owned; absent on a layer nobody has moved. */
  moveState?: DataLayerMoveState;
  /** Whether the whole copy may be repeated into this layer. Server owned; see DataLayerMoveRepeat. */
  moveRepeat?: DataLayerMoveRepeat;
  /**
   * How many times a person has added or removed an attachment on this layer. Adding or removing an
   * attachment leaves no feature edit behind, so the edit guard of a replace import compares this with the
   * copy point. Files a copy job marks as part of its own copy do not count.
   */
  attachmentEdits?: number;
  /** Provenance of the most recent ingest into this layer. Per-layer
   *  because different layers in one v3 item might be sourced from
   *  different files. */
  source?: DataLayerSource;
}

/** Where a layer stands in a move to GratisGIS. */
export type DataLayerMoveStateName =
  | 'copying'
  | 'copied'
  | 'verified'
  | 'switched'
  | 'switchedBack'
  | 'abandoned';

/**
 * What a move step saw on the layer when it was recorded. A later step is refused when the layer no longer
 * matches, so a "verified" label cannot outlive the data it described.
 */
export interface DataLayerMoveEvidence {
  /** The copy job named by the layer's copy point. */
  copyJobId?: string;
  syncVersion: number;
  attachmentEdits: number;
}

/** What the client compared when it marked a copy verified. */
export interface DataLayerMoveSummary {
  rowsCompared: number;
  rowsDiffering: number;
  /** The row hash spec the comparison used, for example "2". */
  hashSpec: string;
}

/** One step of a move, kept so the screen can say who did what and when. */
export interface DataLayerMoveStep {
  state: DataLayerMoveStateName;
  /** The state the layer was in before this step ('none' for the first). */
  from: DataLayerMoveStateName | 'none';
  /** True when this copying step continued another person's copy that was still active. */
  tookOver?: boolean;
  /** The run this copying step began or continued. Kept so a run id is never used twice on a layer. */
  runId?: string;
  /** The layer as this step saw it. Recorded on copied, verified and switched. */
  evidence?: DataLayerMoveEvidence;
  /** What the client compared (verified only). */
  summary?: DataLayerMoveSummary;
  /**
   * Where the source stood before the export read anything (for SDE a time, state id or edit date), recorded on
   * copied. Everything the source changed after it may be missing from the copy. Free text, kept as sent.
   */
  sourcePoint?: string;
  /** When the step was recorded (ISO time). */
  at: string;
  /** UserId of the person who moved the layer to this state. */
  by: string;
  /** Their username when it was recorded, so the history reads without a lookup. */
  byName?: string;
  /** A short note the client attached, for example how date-times in a daylight saving gap were read. */
  note?: string;
}

/**
 * The state of a move to GratisGIS (the ArcGIS Pro add-in). Server owned: a settings save never changes it.
 * A layer in `copying` is incomplete and must not be offered as moved or switched to. `history` keeps the
 * latest steps, newest last.
 */
export interface DataLayerMoveState {
  state: DataLayerMoveStateName;
  /**
   * One id per copy run, made by the copying step. Every later step and every attachment call of the run
   * has to send it, so one person on two computers cannot mix up two copies.
   */
  runId?: string;
  history: DataLayerMoveStep[];
}

/** What a replace import recorded about the layer it just wrote. See `DataLayerSublayer.copyPoint`. */
export interface DataLayerCopyPoint {
  /** The layer's syncVersion right after the import committed. */
  syncVersion: number;
  /** When the import committed (ISO time). */
  copiedAt: string;
  /**
   * The layer's `attachmentEdits` at that moment. See `DataLayerSublayer.attachmentEdits`.
   */
  attachmentEdits: number;
  /**
   * The import job that wrote this copy point. Only this job (once it has succeeded) may mark attachments
   * as part of the copy, and only until a later copy point replaces it.
   */
  copyJobId?: string;
}

/**
 * Whether a layer made by a move may be copied over again while the source is still changing. Server owned.
 * Absent means no: a layer is only ever allowed when the move created it empty, and the flag never turns back on.
 */
export interface DataLayerMoveRepeat {
  allowed: boolean;
  /** Why it ended (or was never on). Plain words for the screen. */
  reason?: string;
}

/** One losing-side edit kept after an optimistic-concurrency 409. */
export interface SyncConflictArtifact {
  id: string;
  at: ISODateString;
  featureId: string;
  op: 'update' | 'delete';
  /** Observation id the client thought was head. */
  baseObservationId?: string;
  /** Losing-side GeoJSON Feature (update) or null (delete). */
  losingSide: {
    type: 'Feature';
    id: string;
    geometry: unknown;
    properties: Record<string, unknown>;
  } | null;
  /** Head feature at conflict time, or null if it was deleted. */
  current: {
    type: 'Feature';
    id: string;
    geometry: unknown;
    properties: Record<string, unknown>;
  } | null;
}

export interface DataLayerDataV3 {
  version: 3;
  storageType: 'postgis';
  layers: DataLayerSublayer[];
  /** Item-level updatedAt. Layer-level updatedAt lives on each layer. */
  updatedAt?: ISODateString;
}

export type DataLayerData =
  | DataLayerDataV1
  | DataLayerDataV2
  | DataLayerDataV3;

export const DEFAULT_DATA_LAYER: DataLayerDataV1 = {
  version: 1,
  fields: [],
  data: { type: 'FeatureCollection', features: [] },
};

/**
 * Default v3 shape used when the create wizard's builder is the starting
 * point. Ships with no layers; the builder adds them. When the user
 * hasn't added any layers we still want `version: 3` so the backend
 * knows to treat this item as multi-layer from birth.
 */
export const DEFAULT_DATA_LAYER_V3: DataLayerDataV3 = {
  version: 3,
  storageType: 'postgis',
  layers: [],
};

// ---------------------------------------------------------------------------
// Feature attachments (#226)
// ---------------------------------------------------------------------------

/**
 * Public record returned by the per-feature attachment list/register
 * endpoints and by the layer-wide bulk list. Bytes live in object
 * storage; this is metadata only. `storageKey` is intentionally
 * omitted from the public shape; clients download via
 * `GET .../attachments/:attId/download` (or the private-asset proxy
 * for browser `<img>` tags) rather than reconstructing a key from
 * `storageUrl`.
 */
export interface FeatureAttachment {
  id: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  /** Browser-facing URL (typically the private-asset proxy path). */
  storageUrl: string;
  createdAt: ISODateString;
  createdBy: string;
}

/**
 * Body for POST .../features/:fid/attachments after the client has
 * completed the presigned PUT. The server HeadObject-checks the key
 * and overwrites `sizeBytes` with the real object size.
 */
export interface RegisterFeatureAttachmentInput {
  fileName: string;
  mime: string;
  sizeBytes: number;
  storageKey: string;
  storageUrl: string;
}

/**
 * One feature's attachments in a layer-wide bulk listing
 * (`GET .../layers/:layerId/attachments`).
 */
export interface FeatureAttachmentGroup {
  featureId: string;
  attachments: FeatureAttachment[];
}

// ---------------------------------------------------------------------------
// Feature API types (used by portal-web and field-app)
// ---------------------------------------------------------------------------

/** A single GeoJSON feature returned by the features REST API. */
export interface FeatureRecord {
  type: 'Feature';
  /** Stable UUID across all versions of this feature. */
  id: string;
  geometry: unknown;
  properties: Record<string, unknown>;
  _meta?: {
    gid: number;
    validFrom: ISODateString;
    /** null means the feature is current. */
    validTo?: ISODateString;
    createdBy: string;
    createdAt: ISODateString;
    editedBy: string;
    editedAt: ISODateString;
  };
}

export interface FeatureCollection {
  type: 'FeatureCollection';
  features: FeatureRecord[];
}

/** Body for POST /items/:id/features (append one or more features). */
export interface AppendFeaturesInput {
  features: Array<{
    /** Client-generated UUID: provide for offline-created features so
     *  parent/child GUIDs established offline survive the sync. */
    globalId?: string;
    geometry?: unknown;
    properties?: Record<string, unknown>;
  }>;
}

/** Body for PATCH /items/:id/features/:fid (partial update). */
export interface UpdateFeatureInput {
  geometry?: unknown;
  properties?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Related tables
// ---------------------------------------------------------------------------

/**
 * Registered relationship between two feature-service items.
 * Stored in the parent item's data.relationships array.
 *
 * Example: nest points (parent) → annual_inspections (child).
 * The child table has a `parent_global_id` UUID column (indexed) that
 * references the parent feature's global_id.
 */
export interface FeatureRelationship {
  /** Stable UUID for this relationship: used in API paths. */
  id: string;
  /** Display name shown in map popups and forms. */
  label: string;
  /** Item ID of the child feature service. */
  relatedItemId: string;
  /** Column name on the child table holding the parent's global_id. */
  fkColumn: string;
  /** Cardinality from the parent's perspective (almost always many). */
  cardinality: 'one-to-many' | 'one-to-one';
}

/**
 * Back-reference stored in the child item's data.parentRelationship.
 * Lets the API quickly find which column is the FK without scanning
 * the parent's relationship list.
 */
export interface ChildRelationshipRef {
  /** Item ID of the parent feature service. */
  parentItemId: string;
  /** Column on this table that holds the parent's global_id. */
  fkColumn: string;
  /** Relationship ID on the parent (for cross-referencing). */
  relationshipId: string;
}

/** Body for POST /items/:id/relationships: register a new relationship. */
export interface CreateRelationshipInput {
  label: string;
  /** Item ID of the child feature service. */
  relatedItemId: string;
  /** Column name to add/use on the child table. Defaults to "parent_global_id". */
  fkColumn?: string;
  cardinality?: 'one-to-many' | 'one-to-one';
}
