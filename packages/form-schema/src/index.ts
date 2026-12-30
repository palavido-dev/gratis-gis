// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ChoiceFilter } from './choice-filter';
import { compileAnchoredPattern, matchAnchoredPattern } from './pattern';
import { bufferDistanceProblem, bufferDrawProblem, bufferInputProblem, bufferLockProblem, bufferLockedMeters, isLegacyPointList, lineStringProblem, polygonProblem, routeProblem } from './map-answers';

export { compileAnchoredPattern, matchAnchoredPattern };
export {
  COORD_DECIMALS,
  MAX_BUFFER_DISTANCE_M,
  MAX_GEOMETRY_VERTICES,
  MAX_RECORD_GEOMETRY_CHARS,
  MAX_ROUTE_STOPS,
  MIN_ROUTE_STOPS,
  MIN_ROUTE_STOP_GAP_M,
  ROUTE_PROFILES,
  SERVER_OWNED_ANSWER_KEYS,
  bufferDistanceProblem,
  bufferDrawProblem,
  bufferLockProblem,
  bufferLockedMeters,
  bufferInputProblem,
  ENGLISH_MAP_PHRASE_LABELS,
  describeMapAnswer,
  formatMapArea,
  formatMapLength,
  geometryChars,
  isLegacyPointList,
  isMapQuestionType,
  lineLengthMeters,
  lineStringProblem,
  normalizeMapAnswer,
  pointProblem,
  polygonAreaSquareMeters,
  polygonProblem,
  ringAreaSquareMeters,
  roundCoord,
  routeProblem,
  routeProfileOf,
  withoutServerOwnedKeys,
  type MapMeasureSystem,
  type MapPhraseLabels,
  type MapPhraseOptions,
  type MapQuestionType,
  type RouteProfile,
} from './map-answers';
/**
 * Form schema for the Data Collection workflow (#131).
 *
 * Two runtimes consume this schema:
 *
 *   - Survey runtime (form-first, Survey123 style): renders the
 *     full form to a respondent. Geometry capture is optional and
 *     declared by a geopoint/geotrace/geoshape question, if any.
 *   - Field runtime (map-first, Field Maps style): the respondent
 *     taps a layer on the map; the form bound to that layer opens
 *     pre-bound to the new feature's geometry. Question types are
 *     constrained to those compatible with the layer's column types.
 *
 * The two runtimes share this schema, the same designer (palette +
 * canvas + properties), the same conditional-visibility evaluator,
 * the same calculation evaluator, and the same validator. The only
 * differentiator is the entry point. See docs/editing-and-collection.md.
 *
 * Goals:
 *
 *   - JSON-serializable (lives on Item.data_json as form-item content
 *     and on Notification payloads when triggers fire).
 *   - Renderer-agnostic (no React, no MapLibre).
 *   - Stable + versioned: `schemaVersion` lets us evolve without
 *     breaking already-captured submissions.
 *   - Expression language is small and total: no eval(), no Function
 *     constructor. The same evaluator runs in the browser and on
 *     the server.
 *   - Future-friendly to layer binding: each question optionally
 *     declares `bindTo` (a column on a data_layer) so the Field
 *     runtime can map a submission straight into a feature row,
 *     while the Survey runtime can still treat the form as
 *     standalone (submissions land in a form_submission_collection).
 */

// ---------------------------------------------------------------------------
// Versioning
// ---------------------------------------------------------------------------

export type FormSchemaVersion = 1;
export const CURRENT_FORM_SCHEMA_VERSION: FormSchemaVersion = 1;

// ---------------------------------------------------------------------------
// Question types
// ---------------------------------------------------------------------------

/**
 * Catalog of every question kind the runtimes know how to render.
 * The Field runtime (map-first) hides kinds that can't bind to a
 * given column type; see `compatibleColumnTypes` below.
 */
export const QUESTION_TYPES = [
  'text', // single-line free text
  'multiline', // multi-line free text (textarea)
  'email', // text + email validation + email keyboard
  'url', // text + URL validation + URL keyboard
  'phone', // text + tel keyboard + light phone validation
  'regex', // text + author-supplied regex pattern
  'number', // free decimal
  'integer', // whole number
  'boolean', // yes/no toggle
  'select-one', // radio buttons or dropdown (controlled by `appearance`)
  'select-many', // checkboxes
  'matrix-single', // grid: rows of statements, one choice per row
  'matrix-multi', // grid: rows of statements, multi choice per row
  'matrix-dropdown', // grid: per-column dropdown choices
  'matrix-rating', // grid: rating-per-row (stars / hearts / thumbs)
  'ranking', // ordered list (drag or arrows to reorder)
  'date', // calendar date
  'time', // wall-clock time
  'datetime', // calendar + clock
  'name', // composite person name (first / middle / last / suffix / prefix)
  'address', // composite postal address
  'photo', // one or more image attachments
  'audio', // audio recording or upload
  'video', // video recording or upload
  'barcode', // scan or type a barcode / QR
  'sketch', // free-form drawing on a canvas
  'file', // generic file upload (any MIME)
  'image-choice', // single/multi choice where each option is an image
  'image-display', // display-only image embed (no value captured)
  'image-hotspot', // click point(s) on a reference image
  'signature', // ink-on-canvas, stored as PNG
  'geopoint', // single lat/lon
  'geotrace', // polyline
  'geoshape', // polygon
  'pick-feature', // tap a feature on a referenced data_layer
  'route', // computed path between two or more points
  'area-buffer', // polygon = buffer of a captured point/line at a distance
  'rating', // 1-5 stars (or configurable max)
  'likert', // single-row Likert (Strongly disagree -> Strongly agree)
  'nps', // Net Promoter Score (0..10 buttons)
  'slider', // numeric range slider
  'calculated', // read-only, derived from `calculate` expression
  'note', // display-only static text (no value captured)
  'divider', // thin visual separator with optional caption
  'acknowledge', // display long-form text + required "I agree" checkbox
  'hidden', // not rendered; value via prefill / calculate
  'page', // page break (for paged surveys)
  'group', // logical grouping with optional repeat (see `repeat`)
] as const;

export type QuestionType = (typeof QUESTION_TYPES)[number];

/**
 * Question types the schema can express but no runtime can capture.
 *
 * These parse, validate, import from XLSForm and round-trip through a
 * save; there is simply no control that lets a respondent answer one.
 * The web runtime draws a placeholder and the field runtime does not
 * handle them at all.
 *
 * One exported list because THREE places have to agree about it and
 * did not: the designer palette offered them as ordinary question
 * types, the runtime drew a placeholder, and the validator went on
 * enforcing `required` on them, which made any form carrying a
 * required one permanently unsubmittable. An author who dragged
 * "Area" into a form and ticked Required shipped a dead end, and
 * nothing anywhere said so.
 *
 * Delete an entry the moment its capture control lands; the palette
 * and the validator both follow from this set.
 */
export const UNCAPTURABLE_QUESTION_TYPES: ReadonlySet<QuestionType> =
  new Set<QuestionType>([
    'route',
  ]);

/** True when no runtime can collect an answer for this question. */
export function isUncapturable(type: QuestionType): boolean {
  return UNCAPTURABLE_QUESTION_TYPES.has(type);
}

// ---------------------------------------------------------------------------
// Common shapes
// ---------------------------------------------------------------------------

/** Stable identifier for a question. Becomes the column name in the
 *  generated layer schema (Path B) or maps to an existing column
 *  (Path A) via `bindTo`. */
export type QuestionId = string;

export interface Choice {
  value: string;
  label: string;
  /** Optional pick_list item id when this choice is sourced from a
   *  reusable pick list. The designer can attach a pick_list item to
   *  populate `choices` automatically. */
  pickListId?: string;
  /**
   * Values of the choice's extra columns, by column key. A narrowed list
   * (`choiceFilter`) compares one of these to an earlier answer. Pick-list
   * entries bring theirs in when the list is resolved.
   */
  values?: Record<string, string>;
}

/** Free-form short hint shown beneath the question. */
export type Hint = string;

/**
 * Layer-binding metadata. When present, the Field runtime maps the
 * captured value into the named column on the target data_layer.
 * The Survey runtime ignores this field; submissions go into a
 * form_submission_collection regardless.
 *
 * `column` is the on-disk column name (snake_case is the convention,
 * matching how the data_layer schema is stored). When omitted, the
 * Field runtime falls back to the question id.
 */
export interface BindTo {
  /** Which layer inside the multi-layer data_layer item; matches
   *  `data_layer.layers[].id`, not `.key`, which has never existed on
   *  a v3 sublayer. Optional for single-layer data_layers. */
  layerKey?: string;
  /**
   * For cross-item relationships: the id of a separate data_layer
   * item that holds the related rows. The form is "anchored" to its
   * own linkedLayerId at the top, but a repeating group can target
   * a different item this way.
   */
  layerItemId?: string;
  /** Column name on the target table. Optional; when omitted the
   *  question id is used. */
  column?: string;
}

// ---------------------------------------------------------------------------
// Per-question shapes
// ---------------------------------------------------------------------------

/**
 * Per-question layout hint. The runtime uses this to flow questions
 * side-by-side instead of one-per-row. Sequential questions whose
 * widths sum to <= 1 sit on the same visual row; the next question
 * past 1 wraps to a new row. `full` always starts a new row.
 *
 * Mobile collapses everything to full-width below ~640px so users
 * never have to operate cramped half-width inputs on a phone.
 */
export type QuestionWidth =
  | 'full'
  | 'half'
  | 'third'
  | 'two-thirds'
  | 'quarter'
  | 'three-quarters';

export interface QuestionLayout {
  /** Width within the form column. Default: 'full'. */
  width?: QuestionWidth | undefined;
}

interface QuestionBase {
  id: QuestionId;
  /** User-facing label. Shown above the input. */
  label: string;
  /** Optional secondary explanatory text. Shown directly under the
   *  question label in the runtime. */
  hint?: Hint | undefined;
  /** Optional longer-form help, shown behind a click-to-reveal "More
   *  info" toggle in the runtime. Use for explanations the responder
   *  might want once but not on every render -- think "what counts
   *  as 'household income'?" or "how to read your meter dial". The
   *  short `hint` stays in the always-visible space; this one is the
   *  expandable companion. Added in Slice 5 of the expression
   *  builder series (#166). */
  guidanceHint?: string | undefined;
  /** When false, the runtime hides the question and clears its
   *  value before submit. Default true. */
  visible?: boolean | undefined;
  /** Conditional visibility -- evaluated against the in-progress
   *  response. When false, behaves like `visible: false`. */
  visibleIf?: Expression | undefined;
  /** Required when truthy. Required-if when an Expression. */
  required?: boolean | Expression | undefined;
  /** Custom validation expression. */
  constraint?: Expression | undefined;
  /** Error message shown when `constraint` fails. */
  message?: string | undefined;
  /** Read-only: the runtime renders a value but does not allow edits. */
  readOnly?: boolean | Expression | undefined;
  /** Optional derived value. When set, the runtime evaluates this
   *  expression after every response change and writes the result
   *  into the response under this question's id. A question with a
   *  `calculate` is implicitly read-only -- the respondent isn't
   *  meant to override a derived value -- so the runtime treats it
   *  the same as `readOnly: true` regardless of the explicit flag.
   *
   *  Historically this lived only on the dedicated `calculated`
   *  question type, but in #164 it moved here so any question type
   *  (number, date, text, select, …) can carry a derived value
   *  without forcing authors to pick a different type. The
   *  `calculated` type still works (its own `calculate` field is
   *  required); the optional one here is the broader knob. */
  calculate?: Expression | undefined;
  /** Layer binding (Field runtime only). */
  bindTo?: BindTo | undefined;
  /** Per-question layout (width within the form column). */
  layout?: QuestionLayout | undefined;
  /** Free-form per-question metadata. */
  meta?: Record<string, unknown> | undefined;
}

/** Numeric fraction (0-1) for a width. Used by the runtime to
 *  pack questions and by helpers that compute row breaks. */
export const WIDTH_FRACTION: Record<QuestionWidth, number> = {
  full: 1,
  half: 1 / 2,
  third: 1 / 3,
  'two-thirds': 2 / 3,
  quarter: 1 / 4,
  'three-quarters': 3 / 4,
};

interface TextQuestion extends QuestionBase {
  type: 'text';
  placeholder?: string;
  /** UTF-16 code-unit cap (matches HTML maxLength). */
  maxLength?: number;
  /** Regex pattern (anchored automatically). */
  pattern?: string;
  /** When true, hides the input value (password-like). Submission
   *  payload is plaintext; this is purely a UI hint. */
  obscured?: boolean;
}

interface MultilineQuestion extends QuestionBase {
  type: 'multiline';
  placeholder?: string;
  maxLength?: number;
  /** Suggested rows. UI may grow as the user types. */
  rows?: number;
}

interface EmailQuestion extends QuestionBase {
  type: 'email';
  placeholder?: string;
  maxLength?: number;
}

interface UrlQuestion extends QuestionBase {
  type: 'url';
  placeholder?: string;
  maxLength?: number;
  /** Restrict to specific protocols, e.g. ['http', 'https']. When
   *  omitted any URL.parse-able value is accepted. */
  allowedProtocols?: string[];
}

interface PhoneQuestion extends QuestionBase {
  type: 'phone';
  placeholder?: string;
  /** ISO 3166 country hint for the renderer (used to default the
   *  country code prefix). Validation stays light: digits + a few
   *  punctuation chars + length sanity check. */
  defaultCountry?: string;
}

interface RegexQuestion extends QuestionBase {
  type: 'regex';
  placeholder?: string;
  /** Author-supplied regex pattern. The runtime anchors it when
   *  validating (^...$). Required for a useful regex question. */
  pattern: string;
  /** Optional flags ("i", "u", etc.). The runtime defaults to no
   *  flags. */
  flags?: string;
  maxLength?: number;
}

interface NumberQuestion extends QuestionBase {
  type: 'number';
  min?: number;
  max?: number;
  step?: number;
  /** ISO 4217 currency code, when this is a money field. Renderer
   *  uses it for the prefix/suffix and to choose precision. */
  currency?: string;
  /** Show as `12,345.67` rather than `12345.67`. */
  thousandsSeparator?: boolean;
}

interface IntegerQuestion extends QuestionBase {
  type: 'integer';
  min?: number;
  max?: number;
}

interface BooleanQuestion extends QuestionBase {
  type: 'boolean';
  /** "Yes" / "No" by default; renderer can override. */
  trueLabel?: string;
  falseLabel?: string;
}

interface SelectOneQuestion extends QuestionBase {
  type: 'select-one';
  choices: Choice[];
  /** `radio` (default) or `dropdown`. */
  appearance?: 'radio' | 'dropdown';
  /** When set, choices come from this pick_list at runtime instead
   *  of the inline `choices` array. The inline `choices` may still
   *  be used as a designer-time preview. */
  pickListId?: string;
  /** Show only the choices whose column matches an earlier answer. Not
   *  offered to authors until web, Android and iPhone all handle it. */
  choiceFilter?: ChoiceFilter;
}

interface SelectManyQuestion extends QuestionBase {
  type: 'select-many';
  choices: Choice[];
  /** Minimum number of selected choices required. */
  minSelected?: number;
  /** Maximum allowed. */
  maxSelected?: number;
  pickListId?: string;
  /** Show only the choices whose column matches an earlier answer. Not
   *  offered to authors until web, Android and iPhone all handle it. */
  choiceFilter?: ChoiceFilter;
}

/**
 * A row in a matrix question. Rows are stable: the row `id` is the
 * key used in the Response, so renaming a row label is safe but
 * deleting and re-adding a row loses any captured value.
 */
export interface MatrixRow {
  id: string;
  label: string;
}

/**
 * A column in a matrix question. For `matrix-single` and `matrix-multi`
 * every column shares the same set of choices (the columns ARE the
 * choices). The `value` is what's stored in the Response.
 */
export interface MatrixColumn {
  value: string;
  label: string;
}

/**
 * Matrix with one selectable column per row (radio grid).
 *
 * Response shape: `Record<rowId, columnValue | null>` -- a flat object
 * keyed by row id, with the chosen column's `value` as the value.
 * Rows the respondent never touched are simply absent.
 */
interface MatrixSingleQuestion extends QuestionBase {
  type: 'matrix-single';
  rows: MatrixRow[];
  columns: MatrixColumn[];
  /** When set, rows are sourced from a pick list at runtime; the
   *  inline `rows` may still be used as a designer-time preview. */
  rowsPickListId?: string;
  /** When true, every row counts toward `required`. When false (the
   *  default), the question's `required` flag means "at least one
   *  row has a value". */
  perRowRequired?: boolean;
}

/**
 * Matrix with one or many selectable columns per row (checkbox grid).
 *
 * Response shape: `Record<rowId, columnValue[]>` -- a flat object
 * keyed by row id, with the array of chosen column values. Rows the
 * respondent never touched are absent.
 */
interface MatrixMultiQuestion extends QuestionBase {
  type: 'matrix-multi';
  rows: MatrixRow[];
  columns: MatrixColumn[];
  rowsPickListId?: string;
  /** Minimum selected columns per row. */
  perRowMinSelected?: number;
  /** Maximum selected columns per row. */
  perRowMaxSelected?: number;
}

/**
 * A column in a `matrix-dropdown` question -- carries its own
 * `choices` list, so each column can be a different dropdown
 * (e.g. "Current state" with one choice set, "Target state" with
 * another).
 */
export interface MatrixDropdownColumn {
  value: string;
  label: string;
  choices: Choice[];
}

/**
 * Matrix where each cell is a per-column dropdown. Useful when the
 * columns aren't parallel choices (the matrix-single / matrix-multi
 * case) but instead are different facets of each row that the
 * respondent answers from different lists.
 *
 * Response shape:
 *   Record<rowId, Record<columnValue, choiceValue | null>>
 */
interface MatrixDropdownQuestion extends QuestionBase {
  type: 'matrix-dropdown';
  rows: MatrixRow[];
  columns: MatrixDropdownColumn[];
  rowsPickListId?: string;
}

/**
 * Matrix where each row gets the same rating widget (stars / hearts
 * / thumbs). Quick way to score a list of items on a shared scale.
 *
 * Response shape: Record<rowId, number> (1..max).
 */
interface MatrixRatingQuestion extends QuestionBase {
  type: 'matrix-rating';
  rows: MatrixRow[];
  rowsPickListId?: string;
  /** Number of icons. Default 5. */
  max?: number;
  /** Icon shape. */
  shape?: 'star' | 'heart' | 'thumb';
  /** When true, every row counts toward `required`. */
  perRowRequired?: boolean;
}

/**
 * Ranking: the respondent orders the choices into a preferred
 * sequence by dragging or by tapping up / down. The Response is an
 * ordered array of choice values.
 *
 * Response shape: string[] -- the values of the choices in the
 * order the respondent placed them.
 */
interface RankingQuestion extends QuestionBase {
  type: 'ranking';
  choices: Choice[];
  pickListId?: string;
  /** Show only the choices whose column matches an earlier answer. Not
   *  offered to authors until web, Android and iPhone all handle it. */
  choiceFilter?: ChoiceFilter;
  /** Minimum number of choices that must be ranked. Default: all. */
  minRanked?: number;
  /** Maximum number of choices the respondent can rank. Useful for
   *  "rank your top 3" prompts -- defaults to all. */
  maxRanked?: number;
}

interface DateQuestion extends QuestionBase {
  type: 'date';
  /** ISO 8601 date or `today`. */
  min?: string;
  max?: string;
}

interface TimeQuestion extends QuestionBase {
  type: 'time';
  /** HH:mm 24-hour. */
  min?: string;
  max?: string;
}

interface DateTimeQuestion extends QuestionBase {
  type: 'datetime';
  /** ISO 8601 timestamp or `now`. */
  min?: string;
  max?: string;
}

/** Components a `name` question can request. The renderer hides
 *  components not in this set (or all six when omitted). */
export type NameComponent =
  | 'prefix'
  | 'first'
  | 'middle'
  | 'last'
  | 'suffix';

/**
 * Composite person name. Captures named subfields. Response shape:
 * `{ prefix?, first?, middle?, last?, suffix? }` -- all optional
 * strings. The form-level `required` flag means at least one of the
 * required components must be filled.
 */
interface NameQuestion extends QuestionBase {
  type: 'name';
  /** Which components to surface. Default: ['first', 'last']. */
  components?: NameComponent[];
  /** Required components. Defaults to ['first', 'last'] when the
   *  question is required. Hidden when the question is optional. */
  requiredComponents?: NameComponent[];
}

/** Components an `address` question can request. */
export type AddressComponent =
  | 'street1'
  | 'street2'
  | 'city'
  | 'region'
  | 'postal'
  | 'country';

/**
 * Composite postal address. Response shape:
 * `{ street1?, street2?, city?, region?, postal?, country? }` --
 * all optional strings. The renderer hides components not in
 * `components`.
 */
interface AddressQuestion extends QuestionBase {
  type: 'address';
  components?: AddressComponent[];
  requiredComponents?: AddressComponent[];
}

interface PhotoQuestion extends QuestionBase {
  type: 'photo';
  /** Max number of attachments. Default 1. */
  maxCount?: number;
  /** Soft cap per file in bytes; renderer warns above this. */
  maxBytes?: number;
}

/**
 * Audio capture. Recorded clip OR uploaded audio file. The runtime
 * uses `<input type="file" accept="audio/*" capture>` to surface the
 * device's recorder when available, with file picker as a fallback.
 *
 * Response shape mirrors FileQuestion:
 *   Array<{ name; mimeType; sizeBytes; dataUrl; durationSec? }>
 *
 * Phase 1 stores audio as data URLs in the offline outbox just like
 * photos / files; Phase 2 swaps in MinIO upload.
 */
interface AudioQuestion extends QuestionBase {
  type: 'audio';
  /** Max attachments. Default 1. */
  maxCount?: number;
  /** Soft cap per clip in bytes; renderer warns above this. */
  maxBytes?: number;
  /** Soft cap per clip in seconds; the renderer can stop the
   *  recorder when it's reached. Optional. */
  maxDurationSec?: number;
}

/**
 * Barcode / QR capture (#147). Captures a single string value.
 * The runtime uses three strategies in priority order:
 *   1. The browser's BarcodeDetector API when available (modern
 *      Chrome / Edge / Android). Decodes from the live camera
 *      feed.
 *   2. The device camera via `<input type="file" capture>` plus a
 *      decoder (zxing-wasm or similar) on the captured frame. Used
 *      when BarcodeDetector is missing.
 *   3. A plain text input fallback so respondents can type the
 *      number off the label when the camera isn't available.
 *
 * Phase 1 ships strategy 3 only (typed input) so we don't bundle
 * a decoder yet. Phases 2 / 3 add the camera paths.
 *
 * Response shape: string (the decoded or typed value).
 */
interface BarcodeQuestion extends QuestionBase {
  type: 'barcode';
  /**
   * Restrict accepted barcode formats. Empty / undefined means
   * "any format the decoder supports". The standard symbologies
   * GIS workflows tend to need (asset tags, inventory) are EAN /
   * Code128 / QR, but expose the full list for completeness.
   */
  formats?: Array<
    | 'qr'
    | 'aztec'
    | 'code128'
    | 'code39'
    | 'code93'
    | 'codabar'
    | 'datamatrix'
    | 'ean13'
    | 'ean8'
    | 'itf'
    | 'pdf417'
    | 'upca'
    | 'upce'
  >;
  /** Allow keyboard fallback even on devices that have a camera.
   *  Default true: respondents with poor light or a glitchy
   *  decoder can always type the number. */
  allowManualEntry?: boolean;
}

/**
 * Sketch (#147). A free-form drawing canvas. Distinguished from
 * Signature by being a multi-stroke / general-purpose drawing
 * surface (think "sketch the location of the damage on this
 * diagram") rather than a one-shot ink-and-confirm. Optionally
 * loads a background image so the sketch sits on top of a
 * reference (a site map, a building floor plan, etc.).
 *
 * Response shape: a PNG data URL of the canvas contents.
 */
interface SketchQuestion extends QuestionBase {
  type: 'sketch';
  /** Optional image painted underneath the user's strokes.
   *  Useful for "annotate this floor plan" workflows. */
  backgroundImageUrl?: string;
  /** Aspect ratio width / height; defaults to 16:9 for the canvas
   *  view. The renderer uses CSS aspect-ratio to keep the canvas
   *  responsive without distorting strokes. */
  aspectRatio?: number;
  /** Soft cap per saved drawing in bytes. */
  maxBytes?: number;
}

/**
 * Video capture. Same model as Audio but with `accept="video/*"`.
 * The mobile recorder is preferred when the device exposes one; the
 * desktop fallback is a normal file picker. We deliberately don't
 * try to transcode in the browser; whatever MIME the device produces
 * (MP4 / WebM / MOV) flows through.
 *
 * Response shape mirrors FileQuestion plus optional duration:
 *   Array<{ name; mimeType; sizeBytes; dataUrl; durationSec? }>
 */
interface VideoQuestion extends QuestionBase {
  type: 'video';
  /** Max attachments. Default 1. */
  maxCount?: number;
  /** Soft cap per clip in bytes. */
  maxBytes?: number;
  /** Soft cap per clip in seconds. Optional. */
  maxDurationSec?: number;
}

/**
 * Generic file upload. Accepts any MIME by default; the optional
 * `accept` array narrows the picker (e.g. ['application/pdf']).
 *
 * Response shape: an array of attachment descriptors:
 *   { name: string; mimeType: string; sizeBytes: number; dataUrl: string }
 *
 * Phase 1 stores the file as a data: URL inside the queued
 * submission, which works for the offline outbox. Phase 2 uploads
 * to MinIO and replaces the data URL with the object key.
 */
interface FileQuestion extends QuestionBase {
  type: 'file';
  /** Max attachments. Default 1. */
  maxCount?: number;
  /** Soft cap per file in bytes. */
  maxBytes?: number;
  /** Accept filter for the picker; matches the HTML `accept`
   *  attribute (e.g. ".pdf,application/pdf"). */
  accept?: string;
}

/** A choice-with-image. Same shape as Choice plus an imageUrl that
 *  the runtime renders as the visual face of the option. */
export interface ImageChoice {
  value: string;
  label: string;
  imageUrl: string;
  /** Optional alternate text. Falls back to `label`. */
  alt?: string;
}

/**
 * Image-choice question: the options are images. Set `multi` to
 * allow more than one selection. Response shape:
 *   - multi=false: chosen value (string) or null
 *   - multi=true: chosen values (string[])
 */
interface ImageChoiceQuestion extends QuestionBase {
  type: 'image-choice';
  choices: ImageChoice[];
  /** Default false: behaves like select-one. */
  multi?: boolean;
  /** Per-row only meaningful for multi=true. */
  minSelected?: number;
  maxSelected?: number;
}

/**
 * Image-display question: a non-interactive image embed. No value
 * is captured. Useful for instructional content above a question.
 */
interface ImageDisplayQuestion extends QuestionBase {
  type: 'image-display';
  imageUrl: string;
  alt?: string;
  /** Optional caption shown below the image. */
  caption?: string;
}

/**
 * Image-hotspot: respondent clicks one or more points on a
 * reference image. Coordinates are captured as fractions of the
 * image's natural size (so the value is resolution-independent).
 *
 * Response shape: Array<{ x: number; y: number }> in [0..1].
 */
interface ImageHotspotQuestion extends QuestionBase {
  type: 'image-hotspot';
  imageUrl: string;
  alt?: string;
  /** Maximum number of points the respondent may place. Default 1. */
  maxPoints?: number;
}

interface SignatureQuestion extends QuestionBase {
  type: 'signature';
}

interface GeoPointQuestion extends QuestionBase {
  type: 'geopoint';
  /** Capture mode hints. The runtime picks the strategy:
   *  - `auto`: prefer GPS, fall back to map-pick.
   *  - `gps`: GPS only.
   *  - `map`: tap-on-map only.
   *  - `manual`: lat/lon text inputs only. */
  capture?: 'auto' | 'gps' | 'map' | 'manual';
}

/** A path. Stored as a GeoJSON LineString (see map-answers.ts); an older list of `{lat, lng}` points still reads. */
interface GeoTraceQuestion extends QuestionBase {
  type: 'geotrace';
}

/** An area. Stored as a GeoJSON Polygon, one closed ring (see map-answers.ts). */
interface GeoShapeQuestion extends QuestionBase {
  type: 'geoshape';
}

/**
 * Pick-feature (#148). Respondent taps a feature on a referenced
 * data_layer; the captured value is a reference to that feature and
 * nothing copied from it (the label is looked up when the record is
 * read, with the reader's own access). Distinct
 * from `geopoint` because the location is constrained to features
 * that actually exist (poles, parcels, transect waypoints, etc.).
 *
 * Phase 1 ships the schema only; the runtime falls back to a
 * placeholder until the map-aware picker lands. Identical pattern
 * to the geotrace / geoshape Phase-1 placeholders that already
 * ship in form-runtime.tsx.
 *
 * Response shape (see map-answers.ts):
 *   { itemId; layerKey; featureId }, plus `unavailable: true` written by
 *   the server when the person who saved it could not read the feature.
 */
interface PickFeatureQuestion extends QuestionBase {
  type: 'pick-feature';
  /** The data_layer item the picker reads from. Required. */
  sourceItemId: string;
  /** For v3 multi-layer items, which sublayer to query. */
  sourceLayerKey?: string;
  /**
   * Optional list of feature columns to snapshot into the response
   * (so a downstream report doesn't have to round-trip the layer).
   * Empty / undefined captures only the feature id and label.
   */
  snapshotFields?: string[];
  /**
   * Constrain the pick to features inside a polygon (a geo_boundary
   * item id). Useful for "pick an asset inside this work area".
   */
  withinBoundaryId?: string;
}

/**
 * Route (#148). Computed path between an ordered list of waypoints.
 * v1 captures the waypoint coordinates plus the routing profile; the
 * geometry itself is computed at submission time by the runtime
 * against whichever routing engine the org has configured (defaults
 * to OSRM / Valhalla / GraphHopper depending on the deployment).
 *
 * Response shape:
 *   { waypoints: Array<[lon, lat]>; profile: ...; distanceMeters?; durationSec?; geometry?: GeoJSON LineString }
 */
interface RouteQuestion extends QuestionBase {
  type: 'route';
  /**
   * Travel mode hint. Defaults to 'driving'. Mirrors the standard
   * OSRM / Valhalla profile vocabulary so the runtime can pass it
   * through without translation.
   */
  profile?: 'auto' | 'pedestrian' | 'bicycle' | 'driving' | 'walking' | 'cycling' | 'truck';
  /**
   * The travel modes a person may choose between, in the order shown. Absent or empty: all of auto, pedestrian and
   * bicycle that the portal's routing offers. A mode the portal cannot route is left out when the form is filled in.
   */
  profiles?: Array<'auto' | 'pedestrian' | 'bicycle'>;
  /** Minimum waypoints (default 2 = origin + destination). */
  minWaypoints?: number;
  /** Maximum waypoints (soft cap; default 10). */
  maxWaypoints?: number;
}

/**
 * Area buffer (#148). Captures a point or line and stores a polygon
 * that's the geographic buffer of that input at a given distance.
 * Useful for "draw a 100m exclusion zone around this trash pile" or
 * "100ft setback from this property line" workflows where the
 * polygon is derivable from a simpler input.
 *
 * Response shape:
 *   { input: GeoJSON Point; distanceMeters: number; geometry: GeoJSON Polygon }
 *
 * Calling out the parallel to the derived_layer buffer tool: this is
 * the *form-time* version (the polygon lives in a single submission)
 * vs. that *layer-time* version (every feature in a layer gets a
 * buffer at read time). They share no code path on purpose: this
 * one is captured once on the device and is allowed to be slightly
 * approximate, the derived_layer one is recomputed against the
 * source on every read with PostGIS precision.
 */
interface AreaBufferQuestion extends QuestionBase {
  type: 'area-buffer';
  /**
   * Whether the captured input is a single point or a polyline.
   * Default 'point'. Only a point is supported for now: a line is refused.
   */
  inputKind?: 'point' | 'line';
  /**
   * Default buffer distance in meters. The respondent can override
   * unless `lockDistance` is true.
   */
  defaultDistanceMeters?: number;
  /** When true, hide the distance editor at runtime. */
  lockDistance?: boolean;
  /** Soft ceiling so a misclick can't generate a planet-size polygon. */
  maxDistanceMeters?: number;
}

interface RatingQuestion extends QuestionBase {
  type: 'rating';
  /** Number of icons (default 5). */
  max?: number;
  /** UI hint: `star` | `heart` | `thumb`. */
  shape?: 'star' | 'heart' | 'thumb';
}

/**
 * Single-row Likert scale. Today this is doable with `select-one`
 * plus careful labeling, but a first-class type lets the runtime
 * render a canonical horizontal scale and lets future analytics
 * treat the value as ordinal rather than categorical.
 *
 * Response: the index of the chosen point (1..points), or null.
 */
interface LikertQuestion extends QuestionBase {
  type: 'likert';
  /** Number of points. Common values: 5 or 7. Default 5. */
  points?: number;
  /** Label for the leftmost point. */
  leftLabel?: string;
  /** Label for the rightmost point. */
  rightLabel?: string;
  /** Optional middle label (shown above the centre point). */
  centerLabel?: string;
}

/**
 * Net Promoter Score: 0..10 buttons with the standard
 * Detractor / Passive / Promoter coloring. Captured as integer.
 */
interface NpsQuestion extends QuestionBase {
  type: 'nps';
  /** Optional caption above the scale (e.g. "How likely..."). */
  caption?: string;
}

interface SliderQuestion extends QuestionBase {
  type: 'slider';
  min: number;
  max: number;
  step?: number;
  showValue?: boolean;
}

interface CalculatedQuestion extends QuestionBase {
  type: 'calculated';
  /** Expression that produces this question's value at runtime.
   *  Re-evaluated whenever a referenced field changes. */
  calculate: Expression;
  /** Display format hint: `text` (default) | `number` | `date`. */
  format?: 'text' | 'number' | 'date';
}

interface NoteQuestion extends QuestionBase {
  type: 'note';
  /** Render as plain or markdown-lite (bold, italic, links). */
  appearance?: 'plain' | 'markdown';
}

/** A thin visual separator. No value captured. The optional
 *  `caption` is shown above the rule. */
interface DividerQuestion extends QuestionBase {
  type: 'divider';
  caption?: string;
}

/**
 * Long-form text plus a required acknowledgement checkbox. When the
 * respondent checks the box the runtime stamps an ISO timestamp so
 * the system has an audit trail of when consent was given.
 *
 * Response shape: `{ acknowledged: boolean, at?: string, body?: string,
 * agreeLabel?: string }`. `body` and `agreeLabel` are the words that were
 * on screen when the box was ticked (absent on older records).
 */
interface AcknowledgeQuestion extends QuestionBase {
  type: 'acknowledge';
  /** Body text shown above the checkbox. Markdown-lite is rendered
   *  the same way as `note.appearance === 'markdown'`. */
  body: string;
  appearance?: 'plain' | 'markdown';
  /** Label next to the checkbox. Default: "I have read and agree". */
  agreeLabel?: string;
}

/**
 * Hidden field. Never rendered. Value comes from URL prefill, a
 * `calculated` expression, or some other surface (e.g. a campaign
 * tracking id seeded by the page). The runtime preserves the
 * captured value across submissions so analytics can stitch the
 * record together.
 */
interface HiddenQuestion extends QuestionBase {
  type: 'hidden';
  /** Default value. Used when no prefill or calculate hits. */
  defaultValue?: string | number | boolean | null;
}

interface PageQuestion extends QuestionBase {
  type: 'page';
  /** Page header text (overrides `label` when present). */
  title?: string;
}

interface GroupQuestion extends QuestionBase {
  type: 'group';
  /** When `repeat` is set, this is a repeating group: the user
   *  captures multiple instances of the inner questions. The Field
   *  runtime maps repeating groups to a related child layer. */
  repeat?:
    | {
        /** Min / max instance count. */
        min?: number | undefined;
        max?: number | undefined;
        /** UI label per added instance ("Add another inspection"). */
        addLabel?: string | undefined;
      }
    | undefined;
  /** Child questions. Pages/groups can nest. */
  children: Question[];
}

export type Question =
  | TextQuestion
  | MultilineQuestion
  | EmailQuestion
  | UrlQuestion
  | PhoneQuestion
  | RegexQuestion
  | NumberQuestion
  | IntegerQuestion
  | BooleanQuestion
  | SelectOneQuestion
  | SelectManyQuestion
  | MatrixSingleQuestion
  | MatrixMultiQuestion
  | MatrixDropdownQuestion
  | MatrixRatingQuestion
  | RankingQuestion
  | DateQuestion
  | TimeQuestion
  | DateTimeQuestion
  | NameQuestion
  | AddressQuestion
  | PhotoQuestion
  | AudioQuestion
  | VideoQuestion
  | BarcodeQuestion
  | SketchQuestion
  | FileQuestion
  | ImageChoiceQuestion
  | ImageDisplayQuestion
  | ImageHotspotQuestion
  | SignatureQuestion
  | GeoPointQuestion
  | GeoTraceQuestion
  | GeoShapeQuestion
  | PickFeatureQuestion
  | RouteQuestion
  | AreaBufferQuestion
  | RatingQuestion
  | LikertQuestion
  | NpsQuestion
  | SliderQuestion
  | CalculatedQuestion
  | NoteQuestion
  | DividerQuestion
  | AcknowledgeQuestion
  | HiddenQuestion
  | PageQuestion
  | GroupQuestion;

// ---------------------------------------------------------------------------
// Top-level form
// ---------------------------------------------------------------------------

export interface FormSchema {
  schemaVersion: FormSchemaVersion;
  /** Matches the `form` item id this schema lives on. */
  id: string;
  title: string;
  description?: string;
  /** Linear list of questions; pages/groups nest inside. The runtime
   *  walks this in order. */
  questions: Question[];
  /** Optional default geometry binding for the Field runtime. When
   *  present, the layer's geometry column is filled from this question
   *  rather than from a separate `geopoint` capture flow. */
  geometryQuestionId?: QuestionId;
  /**
   * Form-level link to a data_layer item. When set, the form is
   * "bound" to that layer:
   *
   *   - Submissions land in the layer's feature table (Field runtime
   *     and any data_collection deployment that picks this form
   *     and the same target layer).
   *   - Designer shows per-question status against the layer's
   *     current schema (matched / new-column-on-save / orphaned).
   *   - Adding a question whose `bindTo.column` doesn't yet exist on
   *     the layer is allowed: it lands as an additive `addColumn`
   *     ALTER the first time a submission references it, per the
   *     schema-evolution policy in editing-and-collection.md.
   *
   * The optional `linkedLayerKey` picks one layer inside a multi-
   * layer data_layer item (single-layer layers omit it).
   */
  linkedLayerId?: string;
  linkedLayerKey?: string;
  /**
   * Submission notification config (#190). When a new submission
   * lands, the backend renders a receipt of the answers and emails
   * it to the form owner (default) and any extra recipients listed
   * here. Phase 1 covers the ~80 percent "thanks for submitting"
   * pattern that AGO + Survey123 only solves with Make / webhooks
   * today; Phase 2 (blocked on report_template) will attach a PDF.
   */
  notify?: {
    /** Additional email addresses that get a copy of every new
     *  submission's rendered receipt. The list is plain RFC-5322
     *  addresses; the backend de-duplicates against the owner's own
     *  address before queueing so the owner never gets two copies. */
    extraRecipients?: string[];
    /** When false, the form owner does not get a submission email.
     *  Useful when the owner is just curating responses for a team
     *  list and the team list is in `extraRecipients`. Defaults to
     *  true. */
    notifyOwner?: boolean;
  };
  /**
   * Response viewer configuration (#91).  The Form item has a
   * built-in "Responses" tab at `/items/<formId>/responses` that
   * renders submissions on a map.  This block carries the author-
   * chosen knobs for that view -- which reference map to inherit
   * basemap/viewport from, which read-side tools to expose, an
   * optional default time-window filter, and whether to hide the
   * submitter column for anonymous-feedback workflows.
   *
   * Folding this onto the form item replaces the legacy `survey`
   * web-app template, which was just a wrapper around these
   * same knobs.  Forms now have one set of responses settings;
   * the Responses tab on the Form designer lets authors edit
   * them in-place.
   *
   * Absent or partial values fall through to defaults: no
   * reference map, the full read-side toolbar minus measure, no
   * lookback filter, submitter column visible.
   */
  responseView?: {
    /** Optional `map` item id whose basemap + viewport the
     *  responses viewer inherits.  Mirrors how the Custom Web App
     *  uses its bound map. */
    mapId?: string;
    /** Subset of read-side tools to expose in the responses
     *  toolbar.  Same enum the Viewer template uses. */
    tools?: Array<
      'select' | 'query' | 'measure' | 'attribute-table' | 'legend' | 'print'
    >;
    /** Default time-window filter, in days back from now.  Authors
     *  set this for "respond log: last 30 days" style surveys;
     *  users can clear it at runtime. */
    defaultLookbackDays?: number;
    /** When true, hide the per-respondent "submitted by" column on
     *  the popup + attribute table.  For surveys gathered
     *  anonymously where the captured user id is meaningless. */
    hideSubmitter?: boolean;
  };
  /** Designer metadata (palette state, last-edit timestamps) the
   *  runtime ignores. */
  meta?: Record<string, unknown>;
  /**
   * Server state, not author state: the engine version this form
   * needs, computed by `requiredEngineVersion()` and written by
   * portal-api on every save, overriding whatever the client sent.
   * A native client compares it with the engine it carries before
   * evaluating the form. See engine-version.ts.
   */
  requiredEngineVersion?: number;
}

// ---------------------------------------------------------------------------
// Expression language
// ---------------------------------------------------------------------------

/**
 * Tiny expression DSL used for visibility, validation, calculations,
 * and required-if. JSON-serializable; no eval, no Function. The same
 * evaluator runs on the browser and the server -- by design, we have
 * one source of truth for "did this submission validate".
 *
 * Operands:
 *   - { ref: 'questionId' }            value of another question
 *   - { value: 42 | 'x' | true | null} literal
 *   - { call: 'today' }                zero-arg builtin
 *   - { call: 'len', args: [...] }     n-arg builtin
 *
 * Operators support short-circuiting via `and` / `or`.
 */
export type Expression =
  | { op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'; left: Operand; right: Operand }
  | { op: 'and' | 'or'; operands: Expression[] }
  | { op: 'not'; operand: Expression }
  | { op: 'in'; left: Operand; right: Operand }
  | { op: 'between'; value: Operand; min: Operand; max: Operand }
  /** Test a value against a regex pattern. The right operand is the
   *  pattern (string); the evaluator anchors with implicit ^...$ to
   *  match XLSForm semantics (whole-value match) and applies optional
   *  flags via the `flags` field (e.g. "i" for case-insensitive).
   *  Added in Slice 4 of the expression builder series (#165). */
  | {
      op: 'matches';
      left: Operand;
      right: Operand;
      flags?: string;
    }
  | {
      op: 'add' | 'sub' | 'mul' | 'div';
      left: Operand;
      right: Operand;
    }
  | { op: 'concat'; operands: Operand[] }
  | { op: 'if'; condition: Expression; then: Operand; else: Operand };

export type Operand =
  | { ref: QuestionId }
  | { value: string | number | boolean | null }
  | { call: BuiltinName; args?: Operand[] };

/** Whitelist of builtins the evaluator knows. Extend deliberately:
 *  every entry here ships in both the browser and the server. */
export const BUILTINS = [
  'today', // current date as YYYY-MM-DD string
  'now', // current ISO datetime string
  'len', // string length (or array length)
  'sum', // numeric sum of a list of refs/values
  'count', // count of selected choices in a select-many
  'coalesce', // first non-null
  'lower',
  'upper',
  // Slice 4 (#165) additions. All ship in both browser + server via
  // the same evaluator; no new dependencies.
  'trim', // strip leading + trailing whitespace
  'contains', // contains(haystack, needle): does the string contain the substring?
  'starts_with', // starts_with(s, prefix)
  'ends_with', // ends_with(s, suffix)
  'substring', // substring(s, start, end?): start/end are 0-based
  'abs', // numeric absolute value
  'round', // round(n, places?): banker's-free, default 0 places
  'floor',
  'ceil',
  'min_of', // min_of(a, b, ...): smallest numeric arg, ignoring nulls
  'max_of', // max_of(a, b, ...): largest numeric arg, ignoring nulls
  'selected', // selected(field, value): is `value` in the array (select-many)
] as const;
export type BuiltinName = (typeof BUILTINS)[number];

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

/** Map of `questionId -> currently captured value`. */
export type Response = Record<string, unknown>;

/**
 * Evaluate an Expression against the in-progress response. Returns
 * any JSON-serialisable value. Throws on malformed schemas (mainly
 * for tests / designer validation).
 */
export function evaluate(expr: Expression | undefined, response: Response): unknown {
  if (!expr || typeof expr !== 'object') return null;
  switch (expr.op) {
    case 'eq':
      return looseEqual(resolve(expr.left, response), resolve(expr.right, response));
    case 'neq':
      return !looseEqual(resolve(expr.left, response), resolve(expr.right, response));
    case 'gt':
      return cmp(expr.left, expr.right, response) > 0;
    case 'gte':
      return cmp(expr.left, expr.right, response) >= 0;
    case 'lt':
      return cmp(expr.left, expr.right, response) < 0;
    case 'lte':
      return cmp(expr.left, expr.right, response) <= 0;
    case 'and':
      return (Array.isArray(expr.operands) ? expr.operands : []).every((e) =>
        Boolean(evaluate(e, response)),
      );
    case 'or':
      return (Array.isArray(expr.operands) ? expr.operands : []).some((e) =>
        Boolean(evaluate(e, response)),
      );
    case 'not':
      return !evaluate(expr.operand, response);
    case 'in': {
      const haystack = resolve(expr.right, response);
      const needle = resolve(expr.left, response);
      if (Array.isArray(haystack)) return haystack.includes(needle);
      if (typeof haystack === 'string' && typeof needle === 'string') {
        return haystack.includes(needle);
      }
      return false;
    }
    case 'between': {
      const v = numericResolve(expr.value, response);
      const lo = numericResolve(expr.min, response);
      const hi = numericResolve(expr.max, response);
      if (v === null || lo === null || hi === null) return false;
      return v >= lo && v <= hi;
    }
    case 'matches': {
      const subject = resolve(expr.left, response);
      const pattern = resolve(expr.right, response);
      if (typeof subject !== 'string' || typeof pattern !== 'string') {
        return false;
      }
      try {
        // Implicit ^...$ anchoring: the responder's whole answer must
        // match. This is the XLSForm convention and matches the
        // existing Pattern-question semantics in validateValue. A bad
        // pattern is a designer-side error, not a respondent-blocking
        // condition, so we treat construction failures as a no-match
        // (false) rather than throwing.
        return matchAnchoredPattern(pattern, expr.flags ?? '', subject) === true;
      } catch {
        return false;
      }
    }
    case 'add':
    case 'sub':
    case 'mul':
    case 'div': {
      const a = numericResolve(expr.left, response);
      const b = numericResolve(expr.right, response);
      if (a === null || b === null) return null;
      switch (expr.op) {
        case 'add':
          return a + b;
        case 'sub':
          return a - b;
        case 'mul':
          return a * b;
        case 'div':
          return b === 0 ? null : a / b;
      }
      return null;
    }
    case 'concat':
      return (Array.isArray(expr.operands) ? expr.operands : [])
        .map((o) => {
          const v = resolve(o, response);
          return v === null || v === undefined ? '' : String(v);
        })
        .join('');
    case 'if':
      return evaluate(expr.condition, response)
        ? resolve(expr.then, response)
        : resolve(expr.else, response);
  }
}

function resolve(operand: Operand, response: Response): unknown {
  // Saved forms are not shape-checked, and a missing or non-object
  // operand used to throw (a 500 on submit, a crash in render). It
  // reads as no value instead.
  if (!operand || typeof operand !== 'object') return null;
  if ('value' in operand) return operand.value;
  if ('ref' in operand) return response[operand.ref] ?? null;
  if (!('call' in operand)) return null;
  // builtin call
  return callBuiltin(operand.call, Array.isArray(operand.args) ? operand.args : [], response);
}

function numericResolve(operand: Operand, response: Response): number | null {
  const v = resolve(operand, response);
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * The lower-case scheme of an absolute URL, or null when `value` is
 * not one: a scheme, a colon, no whitespace, and for a `scheme://`
 * form a non-empty host.
 */
function urlScheme(value: string): string | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):(\S+)$/.exec(value.trim());
  if (!m) return null;
  const rest = m[2]!;
  if (rest.startsWith('//')) {
    const host = rest.slice(2).split(/[/?#]/, 1)[0] ?? '';
    const bare = host.replace(/^[^@]*@/, '').replace(/:\d*$/, '');
    if (bare === '') return null;
  }
  return m[1]!.toLowerCase();
}

/** An attachment answer: captured inline (`dataUrl`) or uploaded (`url`). */
function hasMediaSource(v: object): boolean {
  return (
    typeof (v as { dataUrl?: unknown }).dataUrl === 'string' ||
    typeof (v as { url?: unknown }).url === 'string'
  );
}

/**
 * The designer stores numeric-looking literals as numbers ("2" -> 2,
 * "true" -> true), while select and text answers are strings. Strict
 * equality therefore never matched `rating eq 2` for choice "2". A
 * number or boolean against a string compares by value.
 */
function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'string') return asNumber(b) === a;
  if (typeof b === 'number' && typeof a === 'string') return asNumber(a) === b;
  if (typeof a === 'boolean' && typeof b === 'string') return String(a) === b;
  if (typeof b === 'boolean' && typeof a === 'string') return String(b) === a;
  return false;
}

function cmp(left: Operand, right: Operand, response: Response): number {
  const a = resolve(left, response);
  const b = resolve(right, response);
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  // One side a number: compare numerically when the other side reads
  // as one ("100" gt 18 was false as text).
  if (typeof a === 'number' || typeof b === 'number') {
    const na = asNumber(a);
    const nb = asNumber(b);
    if (na !== null && nb !== null) return na - nb;
  }
  // String compare for everything else (dates compare correctly as
  // ISO strings).
  return String(a ?? '').localeCompare(String(b ?? ''));
}

/**
 * The moment `today` and `now` mean, and the respondent's offset from
 * UTC in minutes. Unset, they read this process's clock and time zone,
 * which is right in the browser or on the phone while the respondent
 * fills the form. The server re-validates at upload time, possibly
 * days later and in UTC, so it sets the capture time and offset with
 * withEvaluationClock; otherwise a valid "not before today" answer
 * failed there.
 */
export interface EvaluationClock {
  now: Date;
  /** Minutes east of UTC (the negation of getTimezoneOffset()). */
  utcOffsetMinutes?: number;
}

let evaluationClock: EvaluationClock | null = null;

/** Run `fn` with `today` and `now` pinned to `clock`. Synchronous. */
export function withEvaluationClock<T>(clock: EvaluationClock | null, fn: () => T): T {
  const previous = evaluationClock;
  evaluationClock = clock;
  try {
    return fn();
  } finally {
    evaluationClock = previous;
  }
}

function callBuiltin(
  name: BuiltinName,
  args: Operand[],
  response: Response,
): unknown {
  switch (name) {
    case 'today': {
      const clock = evaluationClock;
      if (clock && typeof clock.utcOffsetMinutes === 'number') {
        const d = new Date(clock.now.getTime() + clock.utcOffsetMinutes * 60_000);
        const yyyy = d.getUTCFullYear();
        const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(d.getUTCDate()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd}`;
      }
      const d = clock ? clock.now : new Date();
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      return `${yyyy}-${mm}-${dd}`;
    }
    case 'now':
      return (evaluationClock ? evaluationClock.now : new Date()).toISOString();
    case 'len': {
      const v = args[0] ? resolve(args[0], response) : null;
      if (typeof v === 'string') return v.length;
      if (Array.isArray(v)) return v.length;
      return 0;
    }
    case 'sum': {
      let total = 0;
      for (const a of args) {
        const v = numericResolve(a, response);
        if (v !== null) total += v;
      }
      return total;
    }
    case 'count': {
      const v = args[0] ? resolve(args[0], response) : null;
      return Array.isArray(v) ? v.length : 0;
    }
    case 'coalesce': {
      for (const a of args) {
        const v = resolve(a, response);
        if (v !== null && v !== undefined && v !== '') return v;
      }
      return null;
    }
    case 'lower': {
      const v = args[0] ? resolve(args[0], response) : null;
      return typeof v === 'string' ? v.toLowerCase() : v;
    }
    case 'upper': {
      const v = args[0] ? resolve(args[0], response) : null;
      return typeof v === 'string' ? v.toUpperCase() : v;
    }
    case 'trim': {
      const v = args[0] ? resolve(args[0], response) : null;
      return typeof v === 'string' ? v.trim() : v;
    }
    case 'contains': {
      const hay = args[0] ? resolve(args[0], response) : null;
      const needle = args[1] ? resolve(args[1], response) : null;
      if (typeof hay !== 'string' || typeof needle !== 'string') return false;
      return hay.includes(needle);
    }
    case 'starts_with': {
      const s = args[0] ? resolve(args[0], response) : null;
      const prefix = args[1] ? resolve(args[1], response) : null;
      if (typeof s !== 'string' || typeof prefix !== 'string') return false;
      return s.startsWith(prefix);
    }
    case 'ends_with': {
      const s = args[0] ? resolve(args[0], response) : null;
      const suffix = args[1] ? resolve(args[1], response) : null;
      if (typeof s !== 'string' || typeof suffix !== 'string') return false;
      return s.endsWith(suffix);
    }
    case 'substring': {
      const s = args[0] ? resolve(args[0], response) : null;
      const start = args[1] ? numericResolve(args[1], response) : 0;
      const end = args[2] ? numericResolve(args[2], response) : null;
      if (typeof s !== 'string') return '';
      const a = start ?? 0;
      return end === null ? s.substring(a) : s.substring(a, end);
    }
    case 'abs': {
      const v = args[0] ? numericResolve(args[0], response) : null;
      return v === null ? null : Math.abs(v);
    }
    case 'round': {
      const v = args[0] ? numericResolve(args[0], response) : null;
      const places = args[1] ? numericResolve(args[1], response) : 0;
      if (v === null) return null;
      const p = places ?? 0;
      const m = Math.pow(10, p);
      return Math.round(v * m) / m;
    }
    case 'floor': {
      const v = args[0] ? numericResolve(args[0], response) : null;
      return v === null ? null : Math.floor(v);
    }
    case 'ceil': {
      const v = args[0] ? numericResolve(args[0], response) : null;
      return v === null ? null : Math.ceil(v);
    }
    case 'min_of': {
      let best: number | null = null;
      for (const a of args) {
        const v = numericResolve(a, response);
        if (v === null) continue;
        if (best === null || v < best) best = v;
      }
      return best;
    }
    case 'max_of': {
      let best: number | null = null;
      for (const a of args) {
        const v = numericResolve(a, response);
        if (v === null) continue;
        if (best === null || v > best) best = v;
      }
      return best;
    }
    case 'selected': {
      // selected(field, value): for select-many fields whose value is
      // an array of selected option values, true when `value` is one
      // of them. Mirrors the XLSForm convention so authors who know
      // the ODK pattern feel at home.
      const field = args[0] ? resolve(args[0], response) : null;
      const target = args[1] ? resolve(args[1], response) : null;
      if (Array.isArray(field)) {
        return field.some((v) => v === target);
      }
      return field === target;
    }
  }
}

// ---------------------------------------------------------------------------
// Walker / utilities
// ---------------------------------------------------------------------------

/**
 * Iterate every question in the schema, walking into pages/groups.
 * Used by the designer (palette dragdrop), the runtime (visibility
 * resolution), and the validator.
 */
export function* walkQuestions(form: FormSchema): Iterable<Question> {
  yield* walkList(form.questions);
}

function* walkList(qs: Question[]): Iterable<Question> {
  for (const q of qs) {
    yield q;
    if (q.type === 'group') yield* walkList(q.children);
  }
}

/** Lookup by id; O(n) but n is small in practice. */
export function findQuestion(
  form: FormSchema,
  id: QuestionId,
): Question | undefined {
  for (const q of walkQuestions(form)) if (q.id === id) return q;
  return undefined;
}

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

export interface ValidationError {
  questionId: QuestionId;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
}

/** Size cap for an inline signature image: 512 KiB of data-URL text. */
export const MAX_SIGNATURE_DATA_URL_CHARS = 512 * 1024;

const SIGNATURE_DATA_URL_PREFIX = 'data:image/png;base64,';
const SIGNATURE_STORAGE_PREFIX = '/api/portal/storage/';

/** True for an inline PNG data URL that is within the size cap. */
export function isSignatureDataUrl(v: string): boolean {
  if (v.length > MAX_SIGNATURE_DATA_URL_CHARS) return false;
  return v.startsWith(SIGNATURE_DATA_URL_PREFIX);
}

/**
 * True for the address of an already uploaded signature: a path under the
 * portal's storage route, or an absolute http(s) URL. Other schemes
 * (javascript:, data:, file:) are not accepted.
 */
export function isSignatureUrl(v: string): boolean {
  if (v.startsWith(SIGNATURE_STORAGE_PREFIX)) return true;
  return /^https?:\/\//i.test(v);
}

/**
 * Validate a response against the schema. Honors visibility (hidden
 * fields are not validated), required (incl. required-if), constraint
 * expressions, and per-type bounds (min/max length, min/max value,
 * min/max selected, etc).
 *
 * Repeat groups: the runtime stores each repeat group's answers as
 * an array of per-instance objects under `response[groupId]`, and
 * evaluates child visibility / required / constraint expressions
 * against the instance object (see the runtime's GroupField, which
 * hands each instance to its children as their whole response).
 * The walk here mirrors that exactly, the same way pruneHidden
 * does: children of a repeat group are validated once per instance
 * against the instance object, never at top-level keys. The
 * previous flat walk read repeat children at top-level keys, which
 * made any repeat with a required child permanently unsubmittable
 * (the top-level key never exists) while the real instance values
 * went completely unvalidated.
 *
 * Errors inside an instance carry a path-shaped questionId,
 * `<groupId>[<index>].<childId>` (nesting concatenates), so the
 * caller can tell WHICH instance failed.
 */
export function validate(form: FormSchema, response: Response): ValidationResult {
  const errors: ValidationError[] = [];
  validateQuestionList(form.questions, response, '', errors);
  return { ok: errors.length === 0, errors };
}

/**
 * validate(), for a record that is being edited: a path, area, area buffer or picked feature that is exactly the one the record already holds is not
 * checked again, so a record whose stored shape is no longer one the form accepts (it came in by an import, or from before
 * the rules were tightened) can still be saved with other changes. Only a shape that changed is held to the shape rules.
 * A missing answer is never "unchanged", so a required path or area still has to be there.
 */
/** The message of a required question left empty. The phones keep it when they skip the shape rules for an unchanged answer. */
export const REQUIRED_MESSAGE = 'This field is required.';

export function validateKeepingStoredShapes(form: FormSchema, response: Response, stored: Response | undefined): ValidationResult {
  const result = validate(form, response);
  if (result.ok || !stored) return result;
  const shapes = new Set<string>();
  for (const q of walkQuestions(form)) if (q.type === 'geotrace' || q.type === 'geoshape' || q.type === 'area-buffer' || q.type === 'pick-feature') shapes.add(q.id);
  const errors = result.errors.filter((e) => {
    const leaf = e.questionId.split('.').pop()!.replace(/\[\d+\]$/, '');
    if (!shapes.has(leaf) || e.message === REQUIRED_MESSAGE) return true;
    const now = valueAtPath(response, e.questionId);
    return !(now !== undefined && now !== null && JSON.stringify(now) === JSON.stringify(valueAtPath(stored, e.questionId)));
  });
  return { ok: errors.length === 0, errors };
}

/** The value at an answer path such as `visits[0].area`, or undefined. */
function valueAtPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split('.')) {
    const m = /^([^[]+)(?:\[(\d+)\])?$/.exec(part);
    if (!m || cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[m[1]!];
    if (m[2] !== undefined) cur = Array.isArray(cur) ? cur[Number(m[2])] : undefined;
  }
  return cur;
}

/**
 * Shared walker behind validate(). `response` is the evaluation
 * context for this level: the full response at the top, the
 * instance object inside a repeat group. `pathPrefix` accumulates
 * `<groupId>[<index>].` segments so nested repeats stay
 * addressable.
 */
function validateQuestionList(
  questions: Question[],
  response: Response,
  pathPrefix: string,
  errors: ValidationError[],
): void {
  validateLevel(questions, response, effectiveResponse(questions, response), pathPrefix, errors);
}

/**
 * `response` is the real level context (constraints, values, repeat
 * instance arrays). `seen` is the same level with the answers of
 * hidden questions removed (see effectiveResponse); visibleIf and
 * required read it, so a stale answer to a hidden question cannot
 * keep another question shown or required.
 */
function validateLevel(
  questions: Question[],
  response: Response,
  seen: Response,
  pathPrefix: string,
  errors: ValidationError[],
): void {
  for (const q of questions) {
    if (
      q.type === 'page' ||
      q.type === 'note' ||
      q.type === 'divider' ||
      q.type === 'image-display'
    ) {
      continue;
    }
    if (q.type === 'group') {
      if (q.repeat) {
        // Repeat group: instances live under response[q.id]. Gate
        // on the group's own visibility (mirrors pruneHidden's
        // repeat branch); a hidden group's instances are pruned
        // before submit, so validating them would reject data the
        // respondent can neither see nor fix. Nested repeats
        // recurse naturally: the instance object becomes the
        // context, so a repeat inside a repeat reads its own
        // instance array off the parent instance.
        if (!isVisible(q, seen)) continue;
        const instances = response[q.id];
        // The owner's minimum number of entries (`repeat.min`). One
        // message on the group's own path, so every client shows it
        // beside the group. A missing or non-array answer is no entries.
        const min = q.repeat.min;
        if (typeof min === 'number' && Number.isFinite(min) && min > 0) {
          const count = Array.isArray(instances) ? instances.length : 0;
          if (count < min) {
            errors.push({
              questionId: `${pathPrefix}${q.id}`,
              message: `Add at least ${Math.ceil(min)}.`,
            });
          }
        }
        if (!Array.isArray(instances)) continue;
        for (let i = 0; i < instances.length; i += 1) {
          const inst = instances[i];
          const instObj: Response =
            inst && typeof inst === 'object' && !Array.isArray(inst)
              ? (inst as Response)
              : {};
          validateQuestionList(
            q.children,
            instObj,
            `${pathPrefix}${q.id}[${i}].`,
            errors,
          );
        }
        continue;
      }
      // Non-repeat group: children write at the current level's
      // keys (#288), so recurse with the same context and path. A
      // hidden group hides its children (the renderer skips it), so
      // they are not checked: a required question inside it blocked
      // the submit with an error about a field nobody could see.
      if (!isVisible(q, seen)) continue;
      validateLevel(q.children, response, seen, pathPrefix, errors);
      continue;
    }
    if (!isVisible(q, seen)) continue;

    const value = response[q.id];
    // An unticked acknowledge box is no answer, the same as an
    // untouched one. Before, ticking then unticking blocked the form
    // while never touching it let it through.
    const empty =
      q.type === 'acknowledge'
        ? !(value && typeof value === 'object' && (value as { acknowledged?: unknown }).acknowledged === true)
        : isEmpty(value);
    // A question nothing can answer cannot be required. Enforcing it
    // does not protect the data, it just refuses the submission
    // forever: there is no control on screen to satisfy the rule with,
    // so the respondent is told to fill in a field that does not
    // exist. Everything else about the question still validates.
    if (
      isRequired(q, seen) &&
      empty &&
      !isUncapturable(q.type)
    ) {
      errors.push({
        questionId: `${pathPrefix}${q.id}`,
        message: REQUIRED_MESSAGE,
      });
      continue;
    }
    // Matrix questions with perRowRequired enforce row-level checks
    // even when nothing is filled, so we let validateType run. A grid
    // with several choices per row does not: its per-row minimum applies
    // to the rows that have a list, so a blank optional grid passes (a
    // required one is already refused above).
    const skipIfEmpty =
      !(q.type === 'matrix-single' && q.perRowRequired) &&
      !(q.type === 'matrix-rating' && q.perRowRequired);
    if (empty && skipIfEmpty) continue;

    const typeError = validateType(q, value);
    if (typeError) {
      errors.push({ questionId: `${pathPrefix}${q.id}`, message: typeError });
      continue;
    }

    if (q.constraint) {
      const ok = evaluate(q.constraint, response);
      if (!ok) {
        errors.push({
          questionId: `${pathPrefix}${q.id}`,
          message: q.message ?? 'Value is not valid.',
        });
      }
    }
  }
}

export function isVisible(q: Question, response: Response): boolean {
  if (q.visible === false) return false;
  if (!q.visibleIf) return true;
  return Boolean(evaluate(q.visibleIf, response));
}

export function isRequired(q: Question, response: Response): boolean {
  if (q.required === undefined) return false;
  if (typeof q.required === 'boolean') return q.required;
  return Boolean(evaluate(q.required, response));
}

/** Human label for a NameComponent. Exported because the runtime
 *  uses it for placeholders too. */
export function labelForNameComponent(c: NameComponent): string {
  switch (c) {
    case 'prefix':
      return 'Prefix';
    case 'first':
      return 'First name';
    case 'middle':
      return 'Middle name';
    case 'last':
      return 'Last name';
    case 'suffix':
      return 'Suffix';
  }
}

/** Human label for an AddressComponent. */
export function labelForAddressComponent(c: AddressComponent): string {
  switch (c) {
    case 'street1':
      return 'Street address';
    case 'street2':
      return 'Apt / suite';
    case 'city':
      return 'City';
    case 'region':
      return 'State / region';
    case 'postal':
      return 'Postal code';
    case 'country':
      return 'Country';
  }
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  // Plain objects (matrix responses) are empty when no row has any
  // value. We treat null / '' / [] as "no value" recursively.
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return true;
    return entries.every(([, v]) => isEmpty(v));
  }
  return false;
}

function validateType(q: Question, value: unknown): string | null {
  switch (q.type) {
    case 'text':
    case 'multiline': {
      if (typeof value !== 'string') return 'Expected text.';
      if (q.maxLength && value.length > q.maxLength) {
        return `Must be ${q.maxLength} characters or fewer.`;
      }
      if (q.type === 'text' && q.pattern) {
        // Same rule as the `regex` type: a bad pattern is a designer
        // error, so pass rather than throw out of validate(), which
        // the server would turn into a 500 on every submission.
        const ok = matchAnchoredPattern(q.pattern, '', value);
        if (ok === false) return 'Does not match the required format.';
      }
      return null;
    }
    case 'email': {
      if (typeof value !== 'string') return 'Expected text.';
      if (q.maxLength && value.length > q.maxLength) {
        return `Must be ${q.maxLength} characters or fewer.`;
      }
      // Pragmatic email check (RFC 5322 lite). We accept anything
      // with one @, a non-empty local part, and a domain that has at
      // least one dot. The full RFC grammar is famously over-broad
      // and rejects almost no real addresses; this catches typos.
      //
      // Implemented as discrete index-based checks rather than a
      // single regex with three nested `[^\s@]+` runs (which CodeQL
      // js/polynomial-redos flags for backtracking on adversarial
      // inputs like '!@!.!.!.').
      const at = value.indexOf('@');
      const lastAt = value.lastIndexOf('@');
      const hasWhitespace = /\s/.test(value);
      if (
        hasWhitespace ||
        at < 1 ||
        at !== lastAt ||
        at === value.length - 1
      ) {
        return 'Enter a valid email address.';
      }
      const domain = value.slice(at + 1);
      if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) {
        return 'Enter a valid email address.';
      }
      return null;
    }
    case 'url': {
      if (typeof value !== 'string') return 'Expected text.';
      if (q.maxLength && value.length > q.maxLength) {
        return `Must be ${q.maxLength} characters or fewer.`;
      }
      // A pure check, not `new URL`: URL is a platform global that the
      // field engine's QuickJS host does not have, so every value
      // failed on the phone while the web and the server accepted it.
      const scheme = urlScheme(value);
      if (scheme === null) return 'Enter a valid URL.';
      if (q.allowedProtocols && q.allowedProtocols.length > 0) {
        const proto = scheme;
        if (!q.allowedProtocols.includes(proto)) {
          return `URL must use ${q.allowedProtocols.join(' or ')}.`;
        }
      }
      return null;
    }
    case 'phone': {
      if (typeof value !== 'string') return 'Expected text.';
      // Strip allowed punctuation; what's left should be digits with
      // optional leading +. Length sanity: 7..16 digits is the
      // ITU-T E.164 envelope minus a small slack for short codes.
      const cleaned = value.replace(/[\s().-]/g, '');
      if (!/^\+?\d{7,16}$/.test(cleaned)) {
        return 'Enter a valid phone number.';
      }
      return null;
    }
    case 'regex': {
      if (typeof value !== 'string') return 'Expected text.';
      if (q.maxLength && value.length > q.maxLength) {
        return `Must be ${q.maxLength} characters or fewer.`;
      }
      // A bad pattern is a designer error; pass validation rather
      // than block the respondent on something they can't fix.
      const ok = matchAnchoredPattern(q.pattern, q.flags ?? '', value);
      if (ok === false) return q.message ?? 'Does not match the required format.';
      return null;
    }
    case 'number':
    case 'integer': {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) return 'Expected a number.';
      if (q.type === 'integer' && !Number.isInteger(n)) {
        return 'Expected a whole number.';
      }
      if (q.min !== undefined && n < q.min) return `Must be at least ${q.min}.`;
      if (q.max !== undefined && n > q.max) return `Must be at most ${q.max}.`;
      return null;
    }
    case 'boolean':
      if (typeof value !== 'boolean') return 'Expected yes or no.';
      return null;
    case 'select-one':
      if (typeof value !== 'string') return 'Pick one option.';
      // Membership only for inline choices; a pick list is resolved
      // at runtime and is not in the schema.
      if (!q.pickListId && Array.isArray(q.choices) && q.choices.length > 0) {
        if (!q.choices.some((c) => c.value === value)) return 'Pick one of the options.';
      }
      return null;
    case 'select-many': {
      if (!Array.isArray(value)) return 'Pick from the options.';
      if (!q.pickListId && Array.isArray(q.choices) && q.choices.length > 0) {
        const allowed = new Set(q.choices.map((c) => c.value));
        if (value.some((v) => typeof v !== 'string' || !allowed.has(v))) {
          return 'Pick from the options.';
        }
      }
      if (q.minSelected !== undefined && value.length < q.minSelected) {
        return `Pick at least ${q.minSelected}.`;
      }
      if (q.maxSelected !== undefined && value.length > q.maxSelected) {
        return `Pick at most ${q.maxSelected}.`;
      }
      return null;
    }
    case 'matrix-single': {
      // An untouched grid (null or undefined) reads as {} so the per-row
      // check below names the first missing row, as it does once a row
      // has been cleared on the web.
      const given = value ?? {};
      if (typeof given !== 'object' || Array.isArray(given)) {
        return 'Expected one choice per row.';
      }
      const map = given as Record<string, unknown>;
      const validValues = new Set(q.columns.map((c) => c.value));
      for (const row of q.rows) {
        const v = map[row.id];
        if (v === undefined || v === null || v === '') continue;
        if (typeof v !== 'string' || !validValues.has(v)) {
          return `Row "${row.label}" has an unrecognized value.`;
        }
      }
      // Per-row required: every row must have a non-empty selection.
      if (q.perRowRequired) {
        for (const row of q.rows) {
          const v = map[row.id];
          if (v === undefined || v === null || v === '') {
            return `Row "${row.label}" is required.`;
          }
        }
      }
      return null;
    }
    case 'matrix-multi': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return 'Expected selections per row.';
      }
      const map = value as Record<string, unknown>;
      const validValues = new Set(q.columns.map((c) => c.value));
      for (const row of q.rows) {
        const v = map[row.id];
        if (v === undefined || v === null) continue;
        if (!Array.isArray(v)) {
          return `Row "${row.label}" has an unexpected value.`;
        }
        for (const x of v) {
          if (typeof x !== 'string' || !validValues.has(x)) {
            return `Row "${row.label}" has an unrecognized value.`;
          }
        }
        if (
          q.perRowMinSelected !== undefined &&
          v.length < q.perRowMinSelected
        ) {
          return `Row "${row.label}": pick at least ${q.perRowMinSelected}.`;
        }
        if (
          q.perRowMaxSelected !== undefined &&
          v.length > q.perRowMaxSelected
        ) {
          return `Row "${row.label}": pick at most ${q.perRowMaxSelected}.`;
        }
      }
      return null;
    }
    case 'matrix-dropdown': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return 'Expected selections per row.';
      }
      const map = value as Record<string, unknown>;
      const colMap = new Map(q.columns.map((c) => [c.value, c]));
      for (const row of q.rows) {
        const cells = map[row.id];
        if (cells === undefined || cells === null) continue;
        if (
          typeof cells !== 'object' ||
          Array.isArray(cells)
        ) {
          return `Row "${row.label}" has an unexpected value.`;
        }
        for (const [colValue, choice] of Object.entries(
          cells as Record<string, unknown>,
        )) {
          if (choice === null || choice === undefined || choice === '') continue;
          const col = colMap.get(colValue);
          if (!col) {
            return `Row "${row.label}": unknown column "${colValue}".`;
          }
          const validChoices = new Set(col.choices.map((c) => c.value));
          if (typeof choice !== 'string' || !validChoices.has(choice)) {
            return `Row "${row.label}", column "${col.label}" has an unrecognized choice.`;
          }
        }
      }
      return null;
    }
    case 'matrix-rating': {
      const given = value ?? {};
      if (typeof given !== 'object' || Array.isArray(given)) {
        return 'Expected a rating per row.';
      }
      const map = given as Record<string, unknown>;
      const max = q.max ?? 5;
      for (const row of q.rows) {
        const v = map[row.id];
        if (v === undefined || v === null || v === '') continue;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
          return `Row "${row.label}" has an unexpected rating.`;
        }
      }
      if (q.perRowRequired) {
        for (const row of q.rows) {
          const v = map[row.id];
          if (v === undefined || v === null || v === '') {
            return `Row "${row.label}" is required.`;
          }
        }
      }
      return null;
    }
    case 'ranking': {
      if (!Array.isArray(value)) return 'Expected an ordered list.';
      const validValues = new Set(q.choices.map((c) => c.value));
      const seen = new Set<string>();
      for (const v of value) {
        if (typeof v !== 'string' || !validValues.has(v)) {
          return 'List contains an unrecognized choice.';
        }
        if (seen.has(v)) return 'List contains a duplicate choice.';
        seen.add(v);
      }
      const min = q.minRanked ?? 0;
      const max = q.maxRanked ?? q.choices.length;
      if (value.length < min) return `Rank at least ${min}.`;
      if (value.length > max) return `Rank at most ${max}.`;
      return null;
    }
    case 'date':
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return 'Expected a date (YYYY-MM-DD).';
      }
      return null;
    case 'time':
      if (typeof value !== 'string' || !/^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(value)) {
        return 'Expected a time (HH:MM).';
      }
      return null;
    case 'datetime':
      if (
        typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) ||
        Number.isNaN(Date.parse(value))
      ) {
        return 'Expected a date and time.';
      }
      return null;
    case 'name': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return 'Expected a name object.';
      }
      const map = value as Record<string, unknown>;
      // Default to the shown components only: a hidden Last name was
      // demanded with no input on screen. A rule-based `required` is
      // checked by the caller; only a plain `true` implies parts here.
      const shown = (q.components ?? ['first', 'last']).filter(
        (c) => c === 'first' || c === 'last',
      );
      const reqd = q.requiredComponents ?? (q.required === true ? shown : []);
      for (const c of reqd) {
        const v = map[c];
        if (typeof v !== 'string' || v.trim() === '') {
          return `${labelForNameComponent(c)} is required.`;
        }
      }
      return null;
    }
    case 'address': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return 'Expected an address object.';
      }
      const map = value as Record<string, unknown>;
      const reqd = q.requiredComponents ?? [];
      for (const c of reqd) {
        const v = map[c];
        if (typeof v !== 'string' || v.trim() === '') {
          return `${labelForAddressComponent(c)} is required.`;
        }
      }
      return null;
    }
    case 'photo':
      if (!Array.isArray(value)) return 'Expected one or more attachments.';
      if (q.maxCount !== undefined && value.length > q.maxCount) {
        return `Up to ${q.maxCount} attachments allowed.`;
      }
      return null;
    case 'barcode':
      if (typeof value !== 'string') return 'Expected a barcode value.';
      return null;
    case 'sketch':
      if (typeof value !== 'string') return 'Expected a sketch image.';
      if (
        q.maxBytes !== undefined &&
        // data URLs are roughly 4/3 the size of the raw bytes; this
        // is a rough check, fine for a soft cap.
        value.length * 0.75 > q.maxBytes
      ) {
        return `Sketch must be ${q.maxBytes} bytes or smaller.`;
      }
      return null;
    case 'audio':
    case 'video': {
      const kindLabel = q.type === 'audio' ? 'audio clip' : 'video clip';
      if (!Array.isArray(value)) return `Expected one or more ${kindLabel}s.`;
      if (q.maxCount !== undefined && value.length > q.maxCount) {
        return `Up to ${q.maxCount} ${kindLabel}s allowed.`;
      }
      for (const v of value) {
        // An uploaded entry carries `url` (and the storage key), not
        // `dataUrl`; accept either, as the signature branch does.
        if (
          typeof v !== 'object' ||
          v === null ||
          !hasMediaSource(v) ||
          typeof (v as { mimeType?: unknown }).mimeType !== 'string'
        ) {
          return `${kindLabel} entry has an unexpected shape.`;
        }
        if (
          q.maxBytes !== undefined &&
          typeof (v as { sizeBytes?: unknown }).sizeBytes === 'number' &&
          (v as { sizeBytes: number }).sizeBytes > q.maxBytes
        ) {
          return `${kindLabel}s must be ${q.maxBytes} bytes or smaller.`;
        }
      }
      return null;
    }
    case 'file':
      if (!Array.isArray(value)) return 'Expected one or more files.';
      if (q.maxCount !== undefined && value.length > q.maxCount) {
        return `Up to ${q.maxCount} files allowed.`;
      }
      for (const v of value) {
        if (
          typeof v !== 'object' ||
          v === null ||
          typeof (v as { name?: unknown }).name !== 'string' ||
          !hasMediaSource(v)
        ) {
          return 'File entry has an unexpected shape.';
        }
        if (
          q.maxBytes !== undefined &&
          typeof (v as { sizeBytes?: unknown }).sizeBytes === 'number' &&
          (v as { sizeBytes: number }).sizeBytes > q.maxBytes
        ) {
          return `Files must be ${q.maxBytes} bytes or smaller.`;
        }
      }
      return null;
    case 'image-choice': {
      const validValues = new Set(q.choices.map((c) => c.value));
      if (q.multi) {
        if (!Array.isArray(value)) return 'Pick one or more options.';
        for (const v of value) {
          if (typeof v !== 'string' || !validValues.has(v)) {
            return 'Selection contains an unrecognized option.';
          }
        }
        if (q.minSelected !== undefined && value.length < q.minSelected) {
          return `Pick at least ${q.minSelected}.`;
        }
        if (q.maxSelected !== undefined && value.length > q.maxSelected) {
          return `Pick at most ${q.maxSelected}.`;
        }
      } else {
        if (typeof value !== 'string' || !validValues.has(value)) {
          return 'Pick one option.';
        }
      }
      return null;
    }
    case 'image-display':
      // Display-only: no captured value to validate.
      return null;
    case 'acknowledge': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return 'Please acknowledge to continue.';
      }
      const v = (value as { acknowledged?: unknown }).acknowledged;
      if (v !== true) return 'Please acknowledge to continue.';
      return null;
    }
    case 'hidden':
      return null;
    case 'image-hotspot': {
      if (!Array.isArray(value)) return 'Expected one or more points.';
      const max = q.maxPoints ?? 1;
      if (value.length > max) return `Up to ${max} points allowed.`;
      for (const p of value) {
        if (
          typeof p !== 'object' ||
          p === null ||
          typeof (p as { x: unknown }).x !== 'number' ||
          typeof (p as { y: unknown }).y !== 'number'
        ) {
          return 'Point format is invalid.';
        }
        const x = (p as { x: number }).x;
        const y = (p as { y: number }).y;
        if (x < 0 || x > 1 || y < 0 || y > 1) {
          return 'Point is outside the image.';
        }
      }
      return null;
    }
    case 'signature': {
      // The answer is one PNG attachment object (in an array of one):
      // `dataUrl` while waiting to upload, `url` once uploaded. A bare
      // data-URL string is the older stored shape and is still accepted.
      const BAD = 'Expected a signature image.';
      if (typeof value === 'string') return isSignatureDataUrl(value) ? null : BAD;
      if (!Array.isArray(value) || value.length === 0) return BAD;
      if (value.length !== 1) return 'Only one signature is allowed.';
      const att = value[0];
      if (att === null || typeof att !== 'object') return BAD;
      const { url, dataUrl } = att as { url?: unknown; dataUrl?: unknown };
      if (typeof url === 'string') return isSignatureUrl(url) ? null : BAD;
      if (typeof dataUrl === 'string') return isSignatureDataUrl(dataUrl) ? null : BAD;
      return BAD;
    }
    case 'geopoint': {
      const p = value as { lat?: unknown; lng?: unknown };
      if (
        typeof value !== 'object' ||
        value === null ||
        typeof p.lat !== 'number' ||
        typeof p.lng !== 'number' ||
        !Number.isFinite(p.lat) ||
        !Number.isFinite(p.lng) ||
        Math.abs(p.lat) > 90 ||
        Math.abs(p.lng) > 180
      ) {
        return 'Expected a location.';
      }
      return null;
    }
    case 'rating': {
      const max = q.max ?? 5;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
        return `Expected a rating from 1 to ${max}.`;
      }
      return null;
    }
    case 'slider':
      if (typeof value !== 'number' || !Number.isFinite(value) || value < q.min || value > q.max) {
        return `Expected a number from ${q.min} to ${q.max}.`;
      }
      return null;
    case 'calculated':
      return null;
    // An old-shaped value (a list of {lat, lng}) is accepted so a record that holds one stays editable.
    case 'geotrace':
      return isLegacyPointList(value) ? null : lineStringProblem(value);
    case 'geoshape':
      return isLegacyPointList(value) ? null : polygonProblem(value);
    case 'pick-feature': {
      // Required pick: must be an object carrying a featureId (the feature's stable global id), and only the
      // reference is stored (itemId, layerKey, featureId): the label is looked up when the record is read.
      // Author-side validation (sourceItemId is required) lives in
      // the designer / save path; runtime only enforces shape.
      const v = value as { featureId?: unknown; itemId?: unknown; layerKey?: unknown };
      if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        typeof v.featureId !== 'string' ||
        v.featureId.length === 0 ||
        (v.itemId !== undefined && typeof v.itemId !== 'string') ||
        (v.layerKey !== undefined && typeof v.layerKey !== 'string')
      ) {
        return 'Pick a feature on the map.';
      }
      return null;
    }
    case 'route': {
      return routeProblem(value, { min: q.minWaypoints, max: q.maxWaypoints, profiles: q.profiles });
    }
    case 'area-buffer': {
      if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        typeof (value as { distanceMeters?: unknown }).distanceMeters !==
          'number' ||
        !(value as { distanceMeters: number }).distanceMeters ||
        !(value as { input?: unknown }).input ||
        typeof (value as { input: unknown }).input !== 'object'
      ) {
        return 'Capture a location and a buffer distance.';
      }
      // The input is one point.
      if (bufferInputProblem((value as { input: unknown }).input)) {
        return 'Capture a location and a buffer distance.';
      }
      if (!Number.isFinite((value as { distanceMeters: number }).distanceMeters)) {
        return 'Capture a location and a buffer distance.';
      }
      const meters = (value as { distanceMeters: number }).distanceMeters;
      const distanceProblem = bufferDistanceProblem(meters, q.maxDistanceMeters);
      if (distanceProblem) return distanceProblem;
      const lockProblem = bufferLockProblem(meters, bufferLockedMeters(q));
      if (lockProblem) return lockProblem;
      // The server draws the buffer, so what it cannot draw is refused here too (not accepted and then lost).
      const at = (value as { input: { coordinates: number[] } }).input.coordinates;
      return bufferDrawProblem(at[0] as number, at[1] as number, meters);
    }
    case 'likert': {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return 'Pick a point on the scale.';
      }
      const points = q.points ?? 5;
      if (value < 1 || value > points) return 'Pick a point on the scale.';
      return null;
    }
    case 'nps': {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return 'Pick a number from 0 to 10.';
      }
      if (value < 0 || value > 10) return 'Pick a number from 0 to 10.';
      return null;
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Helpers used by the runtime to compute derived values
// ---------------------------------------------------------------------------

/**
 * For every question carrying a `calculate` expression -- whether
 * it's the dedicated `calculated` type (required `calculate`) or any
 * other type that opts in via the optional QuestionBase.calculate
 * (#164) -- recompute its value and write it into the response.
 * Returns the mutated response (callers can rely on identity
 * equality when nothing changed).
 */
/**
 * `skipClock` leaves every expression that reads the clock alone (the
 * server keeps the value the client captured).
 */
export function applyCalculations(
  form: FormSchema,
  response: Response,
  opts: { skipClock?: boolean } = {},
): Response {
  return calculateLevel(form.questions, response, opts.skipClock === true);
}

/** An expression that reads the clock (`today`, `now`). */
function readsClock(expr: Expression): boolean {
  return /"call":"(today|now)"/.test(JSON.stringify(expr));
}

/**
 * One level of the response: top level, or one repeat instance.
 * Repeat children are computed inside each instance, with the
 * instance as their context (as validate reads them); the old flat
 * walk computed them at the top level, where the result was dropped.
 * Expressions see `next`, so a calculation that depends on another
 * one earlier in the form reads the fresh value.
 */
function calculateLevel(
  questions: readonly Question[],
  level: Response,
  skipClock: boolean,
): Response {
  let next = level;
  const put = (id: string, value: unknown) => {
    if (next[id] === value) return;
    if (next === level) next = { ...level };
    next[id] = value;
  };
  for (const q of questions) {
    if (q.type === 'group') {
      if (q.repeat) {
        const instances = next[q.id];
        if (!Array.isArray(instances)) continue;
        let arr: unknown[] = instances;
        instances.forEach((inst, i) => {
          if (!inst || typeof inst !== 'object' || Array.isArray(inst)) return;
          const out = calculateLevel(q.children, inst as Response, skipClock);
          if (out !== inst) {
            if (arr === instances) arr = [...instances];
            arr[i] = out;
          }
        });
        put(q.id, arr);
        continue;
      }
      const out = calculateLevel(q.children, next, skipClock);
      if (out !== next) next = out;
      continue;
    }
    const expr = q.type === 'calculated' ? q.calculate : q.calculate ?? undefined;
    if (!expr) continue;
    // A clock value is taken once. Recomputing now() on every pass
    // changed the response each time, and the web runtime re-rendered
    // without end; the stored value should be the capture time anyway.
    const current = next[q.id];
    if (readsClock(expr) && skipClock) continue;
    if (readsClock(expr) && current !== undefined && current !== null && current !== '') continue;
    put(q.id, evaluate(expr, next));
  }
  return next;
}

/**
 * The response as visibility and requiredness should read it: the
 * answers of hidden questions are removed. A question that is hidden
 * is not part of the answer, so another question's `visibleIf` or
 * `required` must not see what it used to hold (#1002).
 *
 * One pass is not enough: hiding a parent can hide its child, which
 * can hide a grandchild. And removing answers cumulatively is not
 * enough either: a question hidden only because of a stale answer
 * would stay removed after that answer is gone (a `neq` test
 * downstream would then see it as empty). So each round rebuilds the
 * hidden set from the original response minus the previous round's
 * hidden set, until the set stops changing. A form without visibility
 * cycles settles in at most depth + 1 rounds; the round cap only
 * matters for a cycle, where it makes the result arbitrary but
 * deterministic, the same in every client and on the server.
 *
 * `questions` is one level (the form, or a repeat group's children);
 * repeat instances are separate levels and are not entered. The
 * returned object is `response` itself when nothing was removed.
 */
export function effectiveResponse(questions: Question[], response: Response): Response {
  const cap = countLevel(questions) + 2;
  let previous = '';
  let eff = response;
  for (let round = 0; round < cap; round += 1) {
    const hidden: string[] = [];
    collectHidden(questions, eff, true, hidden);
    const drop = hidden.filter((id) => id in response);
    const key = drop.join('\u0000');
    if (key === previous) return eff;
    previous = key;
    if (drop.length === 0) {
      eff = response;
      continue;
    }
    const next: Response = { ...response };
    for (const id of drop) delete next[id];
    eff = next;
  }
  return eff;
}

/** Questions at one level: non-repeat group children answer at the same level (#288). */
function countLevel(questions: Question[]): number {
  let n = 0;
  for (const q of questions) {
    n += 1;
    if (q.type === 'group' && !q.repeat) n += countLevel(q.children);
  }
  return n;
}

function collectHidden(
  questions: Question[],
  eff: Response,
  parentVisible: boolean,
  out: string[],
): void {
  for (const q of questions) {
    const visible = parentVisible && isVisible(q, eff);
    if (!visible) out.push(q.id);
    // Non-repeat group children answer at this level (#288); a repeat
    // group's children live inside its instances.
    if (q.type === 'group' && !q.repeat) collectHidden(q.children, eff, visible, out);
  }
}

/**
 * Strip values for hidden fields so submissions don't leak data the
 * respondent never confirmed. Called by the runtime before submit.
 */
export function pruneHidden(form: FormSchema, response: Response): Response {
  const out: Response = {};
  const seen = effectiveResponse(form.questions, response);
  // Walk the tree manually instead of via walkQuestions so we can
  // tell repeat groups (which carry their full instance array at
  // response[group.id]) apart from non-repeat groups (whose children
  // write to top-level keys per #288). The previous flat walk
  // skipped EVERY group and so dropped repeat-group answers entirely
  // (#344) -- a 2-instance "Inspections" submission would arrive at
  // the server with no group_inspection key at all, the form
  // mirror's per-instance loop never had anything to mirror, and
  // every related-sublayer row + per-instance attachment failed to
  // land. Treating the repeat group as a leaf-with-array fixes that
  // cleanly without changing how non-repeat groups + their children
  // round-trip.
  function walk(qs: Question[]) {
    for (const q of qs) {
      if (
        q.type === 'page' ||
        q.type === 'note' ||
        q.type === 'divider' ||
        q.type === 'image-display'
      ) {
        continue;
      }
      if (q.type === 'group') {
        if (q.repeat) {
          // Repeat group: response[q.id] is an array of instance
          // objects. Keep it as-is. We deliberately do NOT recurse
          // into children -- their values live inside instances,
          // not at top-level keys.
          if (!isVisible(q, seen)) continue;
          if (q.id in response) out[q.id] = response[q.id];
          continue;
        }
        // Non-repeat group: children write to top-level (#288),
        // so recurse and let them be picked up individually. A hidden
        // group drops its children's answers, like validate skips them.
        if (!isVisible(q, seen)) continue;
        walk(q.children);
        continue;
      }
      if (!isVisible(q, seen)) continue;
      if (q.id in response) out[q.id] = response[q.id];
    }
  }
  walk(form.questions);
  return out;
}

// ---------------------------------------------------------------------------
// Designer helpers (used by the form builder UI)
// ---------------------------------------------------------------------------

/**
 * The placeholder a form carries until someone names it, in every language the designer
 * offers. A form saved by an editor in one language and read in another still counts as
 * unnamed. The web test of the message files keeps this list in step with them.
 */
export const UNTITLED_FORM_TITLES: readonly string[] = ['Untitled form', 'Formulario sin título'];

/**
 * The title to show for a form. A written title is kept. A form with none, or with only the
 * placeholder, shows its item's title (when the item has one). A form someone really named
 * "Untitled form" is treated as unnamed too.
 */
export function shownFormTitle(
  formTitle: string | null | undefined,
  itemTitle: string | null | undefined,
): string {
  const own = (formTitle ?? '').trim();
  const named = (itemTitle ?? '').trim();
  const unnamed = own === '' || UNTITLED_FORM_TITLES.some((p) => p === own);
  if (!unnamed) return formTitle as string;
  return named || own || 'Untitled form';
}

/** Generate a fresh, empty FormSchema bound to a given form item id. */
export function emptyForm(id: string, title = 'Untitled form'): FormSchema {
  return {
    schemaVersion: CURRENT_FORM_SCHEMA_VERSION,
    id,
    title,
    questions: [],
  };
}

/** Default question shape per type. The designer drops one of these
 *  into the canvas when the user drags a palette item. */
export function defaultQuestion(type: QuestionType, id: QuestionId): Question {
  const base = { id, label: defaultLabel(type) };
  switch (type) {
    case 'text':
      return { ...base, type };
    case 'multiline':
      return { ...base, type, rows: 3 };
    case 'email':
      return { ...base, type };
    case 'url':
      return { ...base, type };
    case 'phone':
      return { ...base, type };
    case 'regex':
      return { ...base, type, pattern: '.+' };
    case 'number':
      return { ...base, type };
    case 'integer':
      return { ...base, type };
    case 'boolean':
      return { ...base, type };
    case 'select-one':
      return {
        ...base,
        type,
        appearance: 'radio',
        choices: [
          { value: 'option_1', label: 'Option 1' },
          { value: 'option_2', label: 'Option 2' },
        ],
      };
    case 'select-many':
      return {
        ...base,
        type,
        choices: [
          { value: 'option_1', label: 'Option 1' },
          { value: 'option_2', label: 'Option 2' },
        ],
      };
    case 'matrix-single':
      return {
        ...base,
        type,
        rows: [
          { id: 'row_1', label: 'Statement 1' },
          { id: 'row_2', label: 'Statement 2' },
          { id: 'row_3', label: 'Statement 3' },
        ],
        columns: [
          { value: 'strongly_disagree', label: 'Strongly disagree' },
          { value: 'disagree', label: 'Disagree' },
          { value: 'neutral', label: 'Neutral' },
          { value: 'agree', label: 'Agree' },
          { value: 'strongly_agree', label: 'Strongly agree' },
        ],
      };
    case 'matrix-multi':
      return {
        ...base,
        type,
        rows: [
          { id: 'row_1', label: 'Item 1' },
          { id: 'row_2', label: 'Item 2' },
          { id: 'row_3', label: 'Item 3' },
        ],
        columns: [
          { value: 'option_a', label: 'Option A' },
          { value: 'option_b', label: 'Option B' },
          { value: 'option_c', label: 'Option C' },
        ],
      };
    case 'matrix-dropdown':
      return {
        ...base,
        type,
        rows: [
          { id: 'row_1', label: 'Item 1' },
          { id: 'row_2', label: 'Item 2' },
        ],
        columns: [
          {
            value: 'current',
            label: 'Current',
            choices: [
              { value: 'low', label: 'Low' },
              { value: 'medium', label: 'Medium' },
              { value: 'high', label: 'High' },
            ],
          },
          {
            value: 'target',
            label: 'Target',
            choices: [
              { value: 'low', label: 'Low' },
              { value: 'medium', label: 'Medium' },
              { value: 'high', label: 'High' },
            ],
          },
        ],
      };
    case 'matrix-rating':
      return {
        ...base,
        type,
        rows: [
          { id: 'row_1', label: 'Item 1' },
          { id: 'row_2', label: 'Item 2' },
          { id: 'row_3', label: 'Item 3' },
        ],
        max: 5,
        shape: 'star',
      };
    case 'ranking':
      return {
        ...base,
        type,
        choices: [
          { value: 'option_1', label: 'Option 1' },
          { value: 'option_2', label: 'Option 2' },
          { value: 'option_3', label: 'Option 3' },
        ],
      };
    case 'date':
      return { ...base, type };
    case 'time':
      return { ...base, type };
    case 'datetime':
      return { ...base, type };
    case 'name':
      return { ...base, type, components: ['first', 'last'] };
    case 'address':
      return {
        ...base,
        type,
        components: ['street1', 'street2', 'city', 'region', 'postal', 'country'],
      };
    case 'photo':
      return { ...base, type, maxCount: 1 };
    case 'audio':
      return { ...base, type, maxCount: 1 };
    case 'video':
      return { ...base, type, maxCount: 1 };
    case 'barcode':
      return { ...base, type, allowManualEntry: true };
    case 'sketch':
      return { ...base, type, aspectRatio: 16 / 9 };
    case 'file':
      return { ...base, type, maxCount: 1 };
    case 'image-choice':
      return {
        ...base,
        type,
        choices: [
          { value: 'option_1', label: 'Option 1', imageUrl: '' },
          { value: 'option_2', label: 'Option 2', imageUrl: '' },
        ],
      };
    case 'image-display':
      return { ...base, type, imageUrl: '' };
    case 'image-hotspot':
      return { ...base, type, imageUrl: '', maxPoints: 1 };
    case 'signature':
      return { ...base, type };
    case 'geopoint':
      return { ...base, type, capture: 'auto' };
    case 'geotrace':
      return { ...base, type };
    case 'geoshape':
      return { ...base, type };
    case 'pick-feature':
      // sourceItemId is required at save time; the designer surface
      // exposes a picker. Default to the empty string here so
      // hand-rolled JSON authors get a clear validation error rather
      // than a silently broken question.
      return { ...base, type, sourceItemId: '' };
    case 'route':
      return { ...base, type, profile: 'driving', minWaypoints: 2, maxWaypoints: 10 };
    case 'area-buffer':
      return {
        ...base,
        type,
        inputKind: 'point',
        defaultDistanceMeters: 50,
        maxDistanceMeters: 10000,
      };
    case 'rating':
      return { ...base, type, max: 5, shape: 'star' };
    case 'likert':
      return {
        ...base,
        type,
        points: 5,
        leftLabel: 'Strongly disagree',
        rightLabel: 'Strongly agree',
      };
    case 'nps':
      return { ...base, type };
    case 'slider':
      return { ...base, type, min: 0, max: 100, step: 1, showValue: true };
    case 'calculated':
      // Trivial pass-through expression so the field has a valid
      // calculate that never errors. The designer prompts the user
      // to wire in real refs.
      return {
        ...base,
        type,
        calculate: { op: 'concat', operands: [{ value: '' }] },
      };
    case 'note':
      return { ...base, type, appearance: 'plain' };
    case 'divider':
      return { ...base, type, label: '' };
    case 'acknowledge':
      return {
        ...base,
        type,
        body: 'Please read the terms and check the box to continue.',
      };
    case 'hidden':
      return { ...base, type };
    case 'page':
      return { ...base, type, label: 'Page break' };
    case 'group':
      return { ...base, type, children: [] };
  }
}

function defaultLabel(type: QuestionType): string {
  return (
    {
      text: 'Short text',
      multiline: 'Long text',
      email: 'Email',
      url: 'URL',
      phone: 'Phone',
      regex: 'Pattern',
      number: 'Number',
      integer: 'Whole number',
      boolean: 'Yes / No',
      'select-one': 'Single choice',
      'select-many': 'Multiple choice',
      'matrix-single': 'Matrix (single)',
      'matrix-multi': 'Matrix (multi)',
      'matrix-dropdown': 'Matrix (dropdown)',
      'matrix-rating': 'Matrix (rating)',
      ranking: 'Ranking',
      date: 'Date',
      time: 'Time',
      datetime: 'Date and time',
      name: 'Full name',
      address: 'Address',
      photo: 'Photo',
      audio: 'Audio',
      video: 'Video',
      barcode: 'Barcode / QR',
      sketch: 'Sketch',
      file: 'File',
      'image-choice': 'Image choice',
      'image-display': 'Image',
      'image-hotspot': 'Image hotspot',
      signature: 'Signature',
      geopoint: 'Location (point)',
      geotrace: 'Path (polyline)',
      geoshape: 'Area (polygon)',
      'pick-feature': 'Pick a feature',
      route: 'Route',
      'area-buffer': 'Area (buffer)',
      rating: 'Rating',
      likert: 'Likert',
      nps: 'NPS (0-10)',
      slider: 'Slider',
      calculated: 'Calculated',
      note: 'Note',
      divider: 'Divider',
      acknowledge: 'Acknowledge',
      hidden: 'Hidden',
      page: 'New page',
      group: 'Group',
    } satisfies Record<QuestionType, string>
  )[type];
}

/**
 * Generate a unique question id from a label. Lowercase, snake_case,
 * truncated to 40 chars. Not a strict slugifier; the designer
 * deduplicates on save.
 */
export function suggestQuestionId(label: string): string {
  const base = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40);
  return base || 'question';
}

/**
 * Walk the schema and return a Set of all question ids in use, so
 * the designer can avoid id collisions when adding new questions.
 */
export function collectIds(form: FormSchema): Set<string> {
  const ids = new Set<string>();
  for (const q of walkQuestions(form)) ids.add(q.id);
  return ids;
}

/** Ensure a candidate id is unique; appends `_2`, `_3`, ... as needed. */
export function uniqueQuestionId(form: FormSchema, candidate: string): string {
  const existing = collectIds(form);
  // Ids of questions this form once had (kept by the server, which also
  // keeps answers saved under them) are not handed out again, so a new
  // question never inherits answers meant for a removed one. A form from
  // before the list existed has none, so nothing is avoided there.
  const retired = (form as unknown as { retiredQuestionIds?: unknown }).retiredQuestionIds;
  if (Array.isArray(retired)) {
    for (const id of retired) if (typeof id === 'string') existing.add(id);
  }
  if (!existing.has(candidate)) return candidate;
  let i = 2;
  while (existing.has(`${candidate}_${i}`)) i += 1;
  return `${candidate}_${i}`;
}

// ---------------------------------------------------------------------------
// Portable export / import
// ---------------------------------------------------------------------------

/**
 * Envelope used for native GratisGIS form export (#142). Wraps a
 * FormSchema with a small bit of provenance metadata so a future
 * GratisGIS knows the file came from us, what version, and where
 * (informational; for cross-portal migration audits).
 *
 * `schemaVersion` mirrors the inner FormSchema's so you can pick the
 * right migrator if we ever bump it without opening the inner schema.
 */
export interface FormExportEnvelope {
  /** Magic header so importers can sniff before parsing further. */
  kind: 'gratisgis-form';
  /** The form-schema version the inner form is on. */
  schemaVersion: FormSchemaVersion;
  /** ISO timestamp of the export. */
  exportedAt: string;
  /** Optional: free-form note about where the form came from. */
  source?: {
    /** Human-friendly origin (org name, portal URL). */
    portal?: string;
    /** The original form item id at the source portal -- not used
     *  on import, just for trail-of-breadcrumbs. */
    formId?: string;
  };
  /** The portable form. Local-only fields (linkedLayerId, the
   *  linkedLayerTitle in meta) are stripped before this is written;
   *  see `toExportEnvelope`. */
  form: FormSchema;
}

/** Magic kind string we sniff for on import. */
export const FORM_EXPORT_KIND = 'gratisgis-form' as const;

/**
 * Strip everything that's local to one GratisGIS portal so the file
 * is portable. We keep:
 *
 *   - Form title, description, and the question tree (with bindTo
 *     metadata: column names are useful even when the layer doesn't
 *     exist at the destination -- a re-link will line them up by
 *     name).
 *   - Question id, label, hint, validation, expressions, choices.
 *
 * We strip:
 *
 *   - `id` on the FormSchema (this matches the source form item's
 *     id; the destination's form item has a different id).
 *   - `linkedLayerId` / `linkedLayerKey` (refer to a remote item).
 *   - `meta.linkedLayerTitle` (display name of a remote item).
 *
 * We do NOT strip per-question `bindTo`. The destination importer
 * decides whether to clear bindings (if the target layer differs)
 * or keep them (if a layer with the same column names is being
 * relinked).
 */
export function toExportEnvelope(
  form: FormSchema,
  opts: { portal?: string } = {},
): FormExportEnvelope {
  const portable: FormSchema = {
    schemaVersion: form.schemaVersion,
    id: '', // destination assigns
    title: form.title,
    questions: form.questions,
  };
  if (form.description !== undefined) portable.description = form.description;
  if (form.geometryQuestionId !== undefined) {
    portable.geometryQuestionId = form.geometryQuestionId;
  }
  // Drop linkedLayerTitle from meta; keep anything else.
  if (form.meta) {
    const { linkedLayerTitle: _drop, ...rest } = form.meta as Record<
      string,
      unknown
    >;
    void _drop;
    if (Object.keys(rest).length > 0) portable.meta = rest;
  }
  const env: FormExportEnvelope = {
    kind: FORM_EXPORT_KIND,
    schemaVersion: form.schemaVersion,
    exportedAt: new Date().toISOString(),
    form: portable,
  };
  if (opts.portal) {
    env.source = { portal: opts.portal, formId: form.id };
  } else if (form.id) {
    env.source = { formId: form.id };
  }
  return env;
}

/**
 * Apply a portable envelope onto a destination form. Keeps the
 * destination's `id` (the local form item id stays the source of
 * truth), copies title / description / questions / geometry binding
 * from the import. Does NOT carry the source's `linkedLayerId` (the
 * remote layer doesn't exist locally; the user re-links explicitly).
 *
 * Returns the new FormSchema. Caller drives state.
 */
export function fromImportEnvelope(
  env: FormExportEnvelope,
  destinationId: string,
): FormSchema {
  const next: FormSchema = {
    schemaVersion: env.form.schemaVersion,
    id: destinationId,
    title: env.form.title,
    questions: env.form.questions,
  };
  if (env.form.description !== undefined) next.description = env.form.description;
  if (env.form.geometryQuestionId !== undefined) {
    next.geometryQuestionId = env.form.geometryQuestionId;
  }
  if (env.form.meta) next.meta = { ...env.form.meta };
  return next;
}

/**
 * Validate that an unknown blob is a well-formed export envelope.
 * Returns the typed envelope on success or a string error suitable
 * for showing in a dialog.
 */
export function parseExportEnvelope(
  raw: unknown,
): FormExportEnvelope | { error: string } {
  if (!raw || typeof raw !== 'object') {
    return { error: 'Not a valid form export file (expected JSON object).' };
  }
  const r = raw as Record<string, unknown>;
  if (r.kind !== FORM_EXPORT_KIND) {
    return {
      error: `Not a GratisGIS form export. Expected kind="${FORM_EXPORT_KIND}", got "${String(r.kind)}".`,
    };
  }
  if (typeof r.schemaVersion !== 'number') {
    return { error: 'Export is missing a schemaVersion.' };
  }
  if (r.schemaVersion > CURRENT_FORM_SCHEMA_VERSION) {
    return {
      error: `This form was exported from a newer GratisGIS (schema v${r.schemaVersion}). Update this portal to import it.`,
    };
  }
  const form = r.form as Record<string, unknown> | undefined;
  if (!form || typeof form !== 'object') {
    return { error: 'Export is missing the form payload.' };
  }
  if (typeof form.title !== 'string') {
    return { error: 'Form is missing a title.' };
  }
  if (!Array.isArray(form.questions)) {
    return { error: 'Form is missing the questions array.' };
  }
  return raw as FormExportEnvelope;
}

/**
 * Suggest a download filename based on the form title.
 * "Nest Inspections" -> "nest-inspections.gratisgis-form.json"
 */
export function suggestExportFilename(form: FormSchema): string {
  // Trim leading / trailing dashes manually rather than with a
  // `^-+|-+$` regex: the regex form runs slow on adversarial inputs
  // full of dashes (CodeQL js/polynomial-redos), and the loop is
  // O(n) in the worst case with no backtracking.
  let slug = form.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  let start = 0;
  let end = slug.length;
  while (start < end && slug.charCodeAt(start) === 45 /* '-' */) start += 1;
  while (end > start && slug.charCodeAt(end - 1) === 45) end -= 1;
  slug = slug.slice(start, end).slice(0, 60) || 'form';
  return `${slug}.gratisgis-form.json`;
}

// ---------------------------------------------------------------------------
// Auto-form-from-schema (Field Maps style)
// ---------------------------------------------------------------------------

export {
  allowedChoiceIndexes,
  choiceFilterWaiting,
  valuesOutsideNarrowed,
  outsideNarrowed,
  validateNarrowed,
  clearNarrowedAnswers,
  choiceFilterProblems,
  formUsesChoiceFilter,
  isFilterable,
  NO_LONGER_IN_LIST,
  type ChoiceFilter,
  type ChoiceFilterRule,
  type ChoiceFilterProblem,
  type ClearedNote,
  type OutsideNarrowed,
} from './choice-filter';

export {
  generateFormFromLayer,
  type LayerFieldForGeneration,
  type LayerForGeneration,
  type LayerPopupConfigForGeneration,
  type AutoFormOptions,
} from './from-layer';

// Whole-form runtime state for renderers that cannot call the
// per-question primitives themselves (the native field client).
export {
  isReadOnly,
  evaluateFormState,
  type QuestionState,
  type FormState,
} from './runtime-state';

// Engine versioning: which build of this evaluator a form needs. The
// native field client carries an older build than the server for
// months at a time; see engine-version.ts and docs/mobile-field-app.md.
export {
  ENGINE_VERSION,
  CHOICE_FILTER_ENGINE_VERSION,
  QUESTION_TYPE_ENGINE_VERSION,
  EXPRESSION_OP_ENGINE_VERSION,
  BUILTIN_ENGINE_VERSION,
  FORM_SCHEMA_ENGINE_VERSION,
  BEHAVIOUR_ENGINE_VERSION,
  REQUIRED_MAP_CAPTURE_BY_TYPE,
  REQUIRED_MAP_CAPTURE_ENGINE_VERSION,
  engineRequirement,
  requiredEngineVersion,
  engineSupports,
  type EngineRequirement,
  type ExpressionOp,
} from './engine-version';

export {
  unresolvedLogic,
  markLogicHandled,
  type LogicColumn,
  type UnresolvedLogic,
} from './logic-review';

export { featureName } from './feature-name';

// #103: XLSForm / Survey123 importer.  Pure translator from a
// parsed XLSForm workbook into a FormSchema.  See xlsform-import.ts
// for what we translate vs. preserve-as-meta.
export {
  importXlsForm,
  type ImportResult as XlsFormImportResult,
  type ImportOptions as XlsFormImportOptions,
  type XlsFormLogicItem,
  type XlsFormWorkbook,
  type XlsFormSurveyRow,
  type XlsFormChoicesRow,
  type XlsFormSettingsRow,
} from './xlsform-import';

