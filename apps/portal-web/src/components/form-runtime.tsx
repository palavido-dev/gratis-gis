// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { fromLocalInputValue, toLocalInputValue } from '@/lib/local-datetime';
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  geolocationBlock,
  isInsecureGeolocationMessage,
} from '@/lib/geolocation-context';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import { profileUnitSystem } from '@/lib/profile-units';
import type { LngLat } from '@/lib/shape-draw';
import { LocalizedNumberInput } from '@/components/ui/localized-number-input';
import { photoForUpload } from '@/lib/photo-format';
import {
  Camera,
  Image as ImageIcon,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  GripVertical,
  Loader2,
  MapPin,
  Mic,
  Plus,
  Trash2,
  Video as VideoIcon,
  X,
} from 'lucide-react';
import {
  applyCalculations,
  ENGINE_VERSION,
  engineRequirement,
  evaluateFormState,
  isReadOnly,
  isRequired,
  isVisible,
  labelForAddressComponent,
  labelForNameComponent,
  pruneHidden,
  UNCAPTURABLE_QUESTION_TYPES,
  validateKeepingStoredShapes,
  walkQuestions,
  type FormSchema,
  type Question,
  type Response,
  type ValidationError,
  bufferLockedMeters,
} from '@gratis-gis/form-schema';
import {
  attachmentSizeProblem,
  isRetryableUploadError,
  uploadFormAttachment,
} from '@/lib/form-attachment-upload';
import { presignErrorText } from '@/lib/presign-upload';
import { GeoPointMapPicker } from './form-inputs/geopoint-map-picker';
import { PickFeaturePicker } from '@/components/form-inputs/pick-feature-picker';
import { BufferMapPicker } from './form-inputs/buffer-map-picker';
import { RouteMapPicker } from './form-inputs/route-map-picker';
import { ShapeMapPicker } from './form-inputs/shape-map-picker';
import { bufferMax, bufferStart } from '@/lib/buffer-draw';
import { offeredProfiles, routeMax, routeMin, startProfile as routeStartProfile } from '@/lib/route-draw';
import { fetchTravelAvailable } from '@/lib/travel-time';
import { SignatureInput } from './form-inputs/signature-input';
import { useFormat } from '@/lib/i18n/format';
import {
  addRepeatInstance,
  applyValueUpdate,
  isRemovedRankedValue,
  moveRankedItem,
  rankedValues,
  rankingChoicesKnown,
  removeRepeatInstance,
  updateGroupAnswer,
  updateRepeatInstance,
} from '@/lib/form-value-update';
import { formatBytes } from '@/lib/format-bytes';
import { packIntoRows } from '@/lib/form-layout-rows';
import { parseManualPoint } from '@/lib/form-coordinates';
import { LocalPreviews } from '@/lib/form-local-previews';

/**
 * Mobile-first runtime that renders any FormSchema and captures a
 * Response. Used in two places:
 *
 *   - Designer preview pane: live preview of the form while
 *     authoring, with the in-memory schema.
 *   - Respondent page: end-user filling in a published form.
 *     `/forms/<id>/respond` mounts this directly.
 *
 * Mobile + offline considerations:
 *   - Single-column layout, generous tap targets (44+ px).
 *   - Native input types (`date`, `time`, `datetime-local`, `tel`,
 *     `number` with `inputmode`) so phone keyboards do the right
 *     thing.
 *   - No third-party UI deps -- everything renders even if assets
 *     are stale in the service worker cache.
 *   - The submit handler is a hook; the caller decides what to do
 *     with the response (immediate POST when online, or drop into
 *     the IndexedDB outbox when offline).
 *
 * Pages: when the schema contains a `page` question, the runtime
 * renders one page at a time. Without pages, it's a single scroll.
 */
export interface FormRuntimeProps {
  form: FormSchema;
  /** Initial response (e.g. resuming a draft, or pre-filled values
   *  from the Field runtime when the user tapped an existing
   *  feature). */
  initial?: Response;
  /** Async submit handler. Receives the pruned response (hidden
   *  fields stripped, calculations applied) and the form's
   *  schemaVersion so the caller can stamp the submission. */
  /** Resolves once the response is handled. A host that can say what
   *  happened returns it, so the thank-you screen does not claim the
   *  server has the answers when they are only saved on the device. */
  onSubmit: (response: Response) => Promise<void | SubmitOutcome>;
  /** Override the submit button label ("Submit" / "Save" / "Send"). */
  submitLabel?: string;
  /** When true, the form renders read-only with an empty submit
   *  area -- used for designer preview to avoid accidental dummy
   *  submissions. */
  readOnly?: boolean;
  /** When set, the inner <form> gets this DOM id. Lets a parent
   *  surface (#249: the FormModal header Submit) attach a button
   *  outside the form's tree that still submits it via the
   *  `form={id}` HTML association. Pure DOM-level wiring; no shared
   *  React state to keep in sync. */
  formId?: string;
  /** When true, the bottom Submit button is hidden. Used by the
   *  field-runtime FormModal: the modal header already has a
   *  Submit button (wired via the formId form-attribute trick),
   *  so showing a second submit at the bottom of the form is
   *  redundant and confusing. The Back/Next pagination buttons
   *  still render -- only the terminal Submit is suppressed.
   *  (#249.14: prompted by Matt's "what's the difference between
   *  Save Feature and Submit?" feedback.) */
  hideSubmitButton?: boolean;
  /**
   * Fills values the caller works out from the answers so far (a layer
   * rule that fills a common name from a species), as the person fills
   * the form. Must return the same object when it changes nothing, or the
   * form re-renders without end. Runs after the form's own calculations.
   */
  deriveValues?: (response: Response) => Response;
  /**
   * The record's answers as stored, when it is being edited: a path or area that has not been changed is not checked
   * again, so a record whose stored shape is no longer accepted can still be saved with other changes.
   */
  stored?: Response;
}

/** Same answers, key by key, so an equal copy does not count as a change. */
function sameAnswers(a: Response, b: Response): boolean {
  if (a === b) return true;
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every((k) => Object.is(a[k], b[k]));
}

/** What became of a submitted response. */
export type SubmitOutcome =
  | { kind: 'sent' }
  | { kind: 'saved'; signIn?: boolean }
  | { kind: 'failed'; reason: string };

/** The id of the form being filled in, for questions that ask the portal something about their own form. */
const FormIdContext = createContext<string | null>(null);

/**
 * Refuses a form that needs a newer engine than this page runs, instead of
 * showing every choice of a narrowed list or skipping a rule it cannot read.
 * A form made through the API or an archive can carry such a stamp.
 */
/**
 * A form that needs a newer engine than this build has (a feature added after it, such as list narrowing, which is
 * stamped 1000) cannot be filled here. A form with no recognised schema version and nothing else newer is still shown,
 * as it was before this check existed: only its schema version is unknown, which is not a feature this build lacks.
 */
function needsNewerEngine(form: FormRuntimeProps['form']): boolean {
  const need = engineRequirement(form);
  if (need.version <= ENGINE_VERSION) return false;
  const onlyUnknownSchema = need.unknown.length > 0 && need.unknown.every((u) => u.startsWith('schema-version:')) && need.version <= ENGINE_VERSION + 1;
  return !onlyUnknownSchema;
}

export function FormRuntime(props: FormRuntimeProps) {
  const t = useT();
  if (needsNewerEngine(props.form)) {
    return (
      <p role="alert" className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
        {t('formRuntime.cannotFill')}
      </p>
    );
  }
  return <FormRuntimeFill {...props} />;
}

function FormRuntimeFill({
  form,
  initial,
  onSubmit,
  submitLabel,
  readOnly = false,
  formId,
  hideSubmitButton = false,
  deriveValues,
  stored,
}: FormRuntimeProps) {
  const t = useT();
  const resolvedSubmitLabel = submitLabel ?? t('formRuntime.submit');
  const [response, setResponse] = useState<Response>(() =>
    applyCalculations(form, initial ?? {}),
  );
  const [pageIndex, setPageIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<ValidationError[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [outcome, setOutcome] = useState<SubmitOutcome>({ kind: 'sent' });
  // Scope for the "scroll to the first invalid question" lookup after
  // a refused submit, so a second form on the same page cannot be
  // scrolled instead of this one.
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Local copies of files uploaded from this form, for previews (see
  // form-local-previews.ts). Released on submit and on unmount.
  const previewsRef = useRef<LocalPreviews | null>(null);
  if (previewsRef.current === null) previewsRef.current = new LocalPreviews();
  const previews = previewsRef.current;
  useEffect(() => () => previews.clear(), [previews]);

  // Re-run calculations whenever a referenced value might have
  // changed. Cheap because applyCalculations short-circuits on
  // identity equality when nothing actually changed.
  useEffect(() => {
    let next = applyCalculations(form, response);
    if (deriveValues) {
      // The form's own calculations get the last word, so a rule and a
      // form calculation on the same question settle instead of taking turns.
      next = applyCalculations(form, deriveValues(next));
    }
    if (!sameAnswers(next, response)) setResponse(next);
  }, [form, response, deriveValues]);

  const pages = useMemo(() => splitIntoPages(form), [form]);
  const currentPage = pages[pageIndex] ?? pages[0]!;

  // Visible and required per question path, computed once with the
  // answers of hidden questions ignored (#1002), so what the form
  // shows is what validate() and pruneHidden() act on.
  const stateByPath = useMemo(
    () =>
      new Map(
        evaluateFormState(form, response).questions.map((s) => [s.path, s] as const),
      ),
    [form, response],
  );

  const errorByQuestion = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of errors) m.set(e.questionId, e.message);
    return m;
  }, [errors]);

  // `value` may be an updater (see applyValueUpdate) so that a write
  // that lands after an await (an upload finishing) builds on the
  // latest answers rather than the ones from when it started.
  // True from a valid submit until it fails or the form is reset. A
  // late write (a signature or photo upload resolving) is ignored in
  // that window: it belonged to the response being sent, and after
  // "Submit another" it would land in the next person's answers. The
  // ref also stops a double tap on an external Submit button (the
  // field modal's header) from sending the same answers twice.
  const lockedRef = useRef(false);

  function setValue(id: string, value: unknown) {
    if (lockedRef.current) return;
    setResponse((prev) => ({ ...prev, [id]: applyValueUpdate(value, prev[id]) }));
  }

  async function handleSubmit() {
    if (readOnly || lockedRef.current) return;
    const result = validateKeepingStoredShapes(form, response, stored);
    if (!result.ok) {
      setErrors(result.errors);
      // Jump to the first page with an error. An error inside a repeat
      // instance is reported as `<group>[i].<child>`; its page is the
      // group's.
      for (let i = 0; i < pages.length; i += 1) {
        const ids = collectIdsOnPage(pages[i]!);
        if (result.errors.some((e) => ids.has(topLevelId(e.questionId)))) {
          setPageIndex(i);
          break;
        }
      }
      // ...and then to the question itself. Changing the page is not
      // enough on a phone: a long form in a bottom sheet can put the
      // offending field several screens down, so a failed submit
      // rendered a message the collector never saw and the Submit
      // button looked simply dead. After paint, because the error
      // markers do not exist until this render commits.
      const firstErrorId = result.errors[0]?.questionId;
      if (firstErrorId) {
        requestAnimationFrame(() => {
          const el =
            rootRef.current?.querySelector(
              `[data-question-id="${CSS.escape(firstErrorId)}"]`,
            ) ?? null;
          el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
          // Focus the control so the next keystroke lands in the field
          // that needs fixing, and so screen readers announce it.
          const focusable = el?.querySelector<HTMLElement>(
            'input, select, textarea, button, [tabindex]:not([tabindex="-1"])',
          );
          focusable?.focus({ preventScroll: true });
        });
      }
      return;
    }
    setErrors([]);
    setSubmitError(null);
    setSubmitting(true);
    lockedRef.current = true;
    try {
      const result = await onSubmit(pruneHidden(form, response));
      setOutcome(result ?? { kind: 'sent' });
      previews.clear();
      setSubmitted(true);
    } catch (err) {
      lockedRef.current = false;
      setSubmitError(
        err instanceof Error ? err.message : t('formRuntime.submitFailed'),
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (submitted) {
    return (
      <div className="mx-auto flex w-full max-w-xl flex-col items-center gap-3 px-4 py-12 text-center">
        <span
          className={`flex h-12 w-12 items-center justify-center rounded-full ${
            outcome.kind === 'sent' ? 'bg-success/15 text-success' : 'bg-warn/15 text-warn'
          }`}
        >
          <Check className="h-6 w-6" />
        </span>
        <h2 className="text-lg font-semibold tracking-tight text-ink-0">
          {outcome.kind === 'saved'
            ? t('formRuntime.savedHeading')
            : outcome.kind === 'failed'
              ? t('formRuntime.failedHeading')
              : t('formRuntime.submittedHeading')}
        </h2>
        <p role="status" className="text-sm text-muted">
          {outcome.kind === 'saved'
            ? outcome.signIn
              ? t('formRuntime.savedSignInBody')
              : t('formRuntime.savedBody')
            : outcome.kind === 'failed'
              ? t('formRuntime.failedBody', { reason: outcome.reason })
              : t('formRuntime.submittedBody')}
        </p>
        <button
          type="button"
          onClick={() => {
            lockedRef.current = false;
            setResponse(applyCalculations(form, {}));
            setPageIndex(0);
            setSubmitted(false);
          }}
          className="mt-3 inline-flex h-9 items-center rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
        >
          {t('formRuntime.submitAnother')}
        </button>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="mx-auto w-full max-w-xl px-4 pb-24 pt-4 sm:pt-6">
      <header className="mb-4">
        <h1 className="text-xl font-semibold tracking-tight text-ink-0 sm:text-2xl">
          {form.title}
        </h1>
        {form.description ? (
          <p className="mt-1 text-sm text-muted">{form.description}</p>
        ) : null}
        {pages.length > 1 ? (
          <div className="mt-3 flex items-center justify-between">
            <p className="text-xs uppercase tracking-wide text-muted">
              {t('formRuntime.pageProgress', {
                current: pageIndex + 1,
                total: pages.length,
              })}
            </p>
            <div
              className="h-1 flex-1 ml-3 overflow-hidden rounded bg-surface-2"
              aria-hidden
            >
              <div
                className="h-full bg-accent transition-all"
                style={{
                  width: `${((pageIndex + 1) / pages.length) * 100}%`,
                }}
              />
            </div>
          </div>
        ) : null}
      </header>

      <FormIdContext.Provider value={form.id}>
      <form
        id={formId}
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (pageIndex < pages.length - 1) {
            setPageIndex(pageIndex + 1);
          } else {
            void handleSubmit();
          }
        }}
      >
        {readOnly ? null : <PickSourceNotice form={form} />}

        {/* Page-level row-packing. Same machinery is reused inside
            groups and repeating instances via PackedRows so the
            author's side-by-side layout shows up everywhere, not
            just at the root. Mobile collapses to full-width. */}
        <LocalPreviewsContext.Provider value={previews}>
          <FormStateContext.Provider value={stateByPath}>
            <PackedRows
              questions={currentPage.questions}
              response={response}
              errorByQuestion={errorByQuestion}
              readOnly={readOnly}
              onSet={setValue}
            />
          </FormStateContext.Provider>
        </LocalPreviewsContext.Provider>

        {submitError ? (
          <p className="rounded-md border border-danger/40 bg-danger/5 px-3 py-2 text-sm text-danger">
            {submitError}
          </p>
        ) : null}

        {/* With the parent owning Submit on a one-page form, this bar
            has nothing to hold, and as a sticky empty strip it covered
            the last lines of the form (#772). Multi-page forms keep it
            for Back and Next. */}
        {hideSubmitButton && !readOnly && pageIndex === 0 && pages.length <= 1 ? null : (
        <div className="sticky bottom-0 left-0 right-0 -mx-4 mt-6 flex items-center gap-2 border-t border-border bg-surface-1 px-4 py-3">
          {pageIndex > 0 ? (
            <button
              type="button"
              onClick={() => setPageIndex(pageIndex - 1)}
              className="inline-flex h-11 items-center gap-1 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
            >
              <ChevronLeft className="h-4 w-4" />
              {t('formRuntime.back')}
            </button>
          ) : null}
          <div className="flex-1" />
          {readOnly ? (
            <span className="text-xs text-muted">
              {t('formRuntime.previewMode')}
            </span>
          ) : pageIndex < pages.length - 1 ? (
            <button
              type="submit"
              className="inline-flex h-11 items-center gap-1 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground hover:opacity-90"
            >
              {t('formRuntime.next')}
              <ChevronRight className="h-4 w-4" />
            </button>
          ) : hideSubmitButton ? (
            // #249.14: parent surface owns the Submit affordance
            // (e.g. the field-runtime FormModal header). Render a
            // tiny submitting indicator when a submit is in flight
            // so users still see feedback, but don't duplicate the
            // primary button.
            submitting ? (
              <span className="inline-flex items-center gap-1 text-xs text-muted">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('formRuntime.submitting')}
              </span>
            ) : null
          ) : (
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex h-11 items-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : null}
              {resolvedSubmitLabel}
            </button>
          )}
        </div>
        )}
      </form>
      </FormIdContext.Provider>
    </div>
  );
}

// ---- Per-question rendering -------------------------------------

/**
 * Where the questions being rendered sit in the response: '' at the
 * top level, `<group>[<i>].` inside repeat instance i. It matches the
 * ids validate() reports, so an error inside an instance finds its
 * field, and it scopes element ids and radio names, which repeated per
 * instance and made one instance's radios clear another's.
 */
const FieldPathContext = createContext('');

/** Per-path visible and required, from evaluateFormState. */
const FormStateContext = createContext<Map<
  string,
  { visible: boolean; required: boolean }
> | null>(null);

/** The runtime's local previews; a fallback instance outside one. */
const LocalPreviewsContext = createContext<LocalPreviews>(new LocalPreviews());

/** The id a question's control and label use, unique in the form. */
function useFieldId(q: Question): string {
  return useContext(FieldPathContext) + q.id;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function QuestionField({
  q,
  response,
  error,
  readOnly,
  onChange,
  setValue,
  errorByQuestion,
}: {
  q: Question;
  response: Response;
  error: string | null;
  readOnly: boolean;
  onChange: (v: unknown) => void;
  /**
   * Top-level setter from the form root. Non-repeating groups use it
   * directly so their child questions write at the top level of the
   * response (matching pruneHidden's expectation), instead of nesting
   * under the group's id. Repeat groups don't need it: each instance
   * is its own response object passed in.
   */
  setValue?: (id: string, v: unknown) => void;
  /** Errors by validate()'s question path, for questions inside a group. */
  errorByQuestion?: Map<string, string> | undefined;
}) {
  const t = useT();
  const path = useContext(FieldPathContext);
  const state = useContext(FormStateContext)?.get(path + q.id);
  if (!(state ? state.visible : isVisible(q, response))) return null;

  if (q.type === 'page') return null;
  if (q.type === 'hidden') return null;
  if (q.type === 'note') {
    return (
      <div className="rounded-md border border-border bg-surface-2/40 px-3 py-2 text-sm text-ink-1">
        {q.label}
      </div>
    );
  }
  if (q.type === 'divider') {
    return <Input q={q} value={null} readOnly={readOnly} onChange={onChange} />;
  }
  if (q.type === 'image-display') {
    return <Input q={q} value={null} readOnly={readOnly} onChange={onChange} />;
  }
  if (q.type === 'group') {
    return (
      <GroupField
        q={q}
        response={response}
        error={error}
        readOnly={readOnly}
        onChange={onChange}
        errorByQuestion={errorByQuestion}
        {...(setValue ? { setValue } : {})}
      />
    );
  }

  const value = response[q.id];
  const required = state ? state.required : isRequired(q, response);
  const fieldId = path + q.id;
  const requiredMark = required ? (
    <span className="ml-0.5 text-danger" aria-hidden>
      *
    </span>
  ) : null;

  return (
    // data-question-id is what the submit handler scrolls to on a
    // failed validation. Marked on the wrapper rather than the control
    // because a question can render several inputs (a matrix, a
    // select-many) and the label is the part worth bringing into view.
    <div className="space-y-1" data-question-id={fieldId}>
      <label
        className="block text-sm font-medium text-ink-0"
        htmlFor={fieldId}
      >
        {q.label}
        {requiredMark}
      </label>
      {q.hint ? <p className="text-xs text-muted">{q.hint}</p> : null}
      {q.guidanceHint ? (
        <details className="text-xs text-muted">
          <summary className="cursor-pointer text-accent hover:underline">
            {t('formRuntime.moreInfo')}
          </summary>
          <p className="mt-1 whitespace-pre-line text-muted">
            {q.guidanceHint}
          </p>
        </details>
      ) : null}
      {/* A wrapper, not the control, carries aria-invalid and the
          describedby because `Input` is a switch over every question
          type and does not forward attributes, and a matrix or a
          select-many renders several controls with no single one to
          mark. Assistive tech reads these reliably only off the
          focused control, so today the announcement comes from the
          role="alert" message below; moving the attributes onto each
          control means threading them through `Input`, which is the
          real fix and is still owed. */}
      <div
        {...(error
          ? { 'aria-invalid': true, 'aria-describedby': `${fieldId}-error` }
          : {})}
      >
        <Input q={q} value={value} readOnly={readOnly} onChange={onChange} />
      </div>
      {error ? (
        <p
          id={`${fieldId}-error`}
          className="text-xs font-medium text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}

function GroupField({
  q,
  response,
  error,
  readOnly,
  onChange,
  setValue,
  errorByQuestion,
}: {
  q: Extract<Question, { type: 'group' }>;
  response: Response;
  error: string | null;
  readOnly: boolean;
  onChange: (v: unknown) => void;
  setValue?: (id: string, v: unknown) => void;
  errorByQuestion?: Map<string, string> | undefined;
}) {
  const t = useT();
  const path = useContext(FieldPathContext);
  // A stable key per repeat instance. Keyed by index, a removed
  // instance handed its component state to the next one, and an upload
  // that resolved after an earlier instance was removed wrote into the
  // wrong instance (or a new phantom one). Writes look the instance up
  // by key when they land, and are dropped if it is gone.
  const keysRef = useRef<number[]>([]);
  const nextKeyRef = useRef(0);
  // Non-repeating group is purely a visual container. Children's
  // responses live at the TOP LEVEL of `response`, keyed by their
  // question id (matching pruneHidden + walkQuestions which only
  // know about top-level keys). The group's own id is never a key
  // in the response. Falls back to the legacy nested model if no
  // top-level setValue was threaded down (defensive; shouldn't
  // happen in practice).
  //
  // Repeat groups are different: each instance is its own response
  // object stored in an array under response[q.id], and child
  // questions write into the instance via the inner closure.
  if (!q.repeat) {
    if (setValue) {
      return (
        <fieldset className="rounded-md border border-border bg-surface-2/30 p-3">
          <legend className="px-2 text-sm font-medium text-ink-0">
            {q.label}
          </legend>
          <PackedRows
            questions={q.children}
            response={response}
            errorByQuestion={errorByQuestion}
            readOnly={readOnly}
            onSet={setValue}
          />
        </fieldset>
      );
    }
    // Legacy path: no setValue threaded down. Keep nesting so the
    // group at least round-trips its own state, even if pruneHidden
    // will drop the children. Should be unreachable now that the
    // root PackedRows passes setValue.
    const inner = (response[q.id] as Response | undefined) ?? ({} as Response);
    return (
      <fieldset className="rounded-md border border-border bg-surface-2/30 p-3">
        <legend className="px-2 text-sm font-medium text-ink-0">
          {q.label}
        </legend>
        <PackedRows
          questions={q.children}
          response={inner}
          readOnly={readOnly}
          onSet={(id, v) =>
            onChange((prev: unknown) => updateGroupAnswer(prev, id, v))
          }
        />
      </fieldset>
    );
  }
  const instances = (Array.isArray(response[q.id])
    ? (response[q.id] as Response[])
    : []) as Response[];
  const keys = keysRef.current;
  while (keys.length < instances.length) {
    keys.push(nextKeyRef.current);
    nextKeyRef.current += 1;
  }
  if (keys.length > instances.length) keys.length = instances.length;
  return (
    <fieldset
      className="rounded-md border border-border bg-surface-2/30 p-3"
      data-question-id={`${path}${q.id}`}
    >
      <legend className="px-2 text-sm font-medium text-ink-0">{q.label}</legend>
      <div className="space-y-3">
        {instances.map((inst, idx) => {
          const key = keys[idx]!;
          return (
          <div key={key} className="rounded-md border border-border bg-surface-1 p-3">
            <div className="mb-2 flex items-center justify-between text-xs uppercase tracking-wide text-muted">
              <span>
                {t('formRuntime.instanceLabel', { index: idx + 1 })}
              </span>
              {!readOnly ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-danger"
                  onClick={() => {
                    const at = keysRef.current.indexOf(key);
                    if (at < 0) return;
                    keysRef.current.splice(at, 1);
                    onChange((prev: unknown) => removeRepeatInstance(prev, at));
                  }}
                >
                  <Trash2 className="h-3 w-3" />
                  {t('formRuntime.removeInstance')}
                </button>
              ) : null}
            </div>
            <FieldPathContext.Provider value={`${path}${q.id}[${idx}].`}>
              <PackedRows
                questions={q.children}
                response={inst}
                errorByQuestion={errorByQuestion}
                readOnly={readOnly}
                onSet={(id, v) => {
                  // Built from the latest array, not the render-time
                  // `instances`: a photo upload that resolves after the
                  // collector typed in another instance used to put the
                  // whole pre-upload array back.
                  onChange((prev: unknown) => {
                    const at = keysRef.current.indexOf(key);
                    return at < 0 ? prev : updateRepeatInstance(prev, at, id, v);
                  });
                }}
              />
            </FieldPathContext.Provider>
          </div>
          );
        })}
        {!readOnly &&
        (q.repeat.max === undefined || instances.length < q.repeat.max) ? (
          <button
            type="button"
            onClick={() => {
              onChange((prev: unknown) => addRepeatInstance(prev));
            }}
            className="inline-flex h-9 items-center gap-1 rounded-md border border-dashed border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
          >
            <Plus className="h-4 w-4" />
            {q.repeat.addLabel ?? `Add another ${q.label}`}
          </button>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </fieldset>
  );
}

/**
 * Render a flat list of questions packed into rows by their declared
 * widths. Used at the top of every page and inside every group / repeat
 * instance so the side-by-side layout the author set up shows up
 * everywhere, not just at the form's root level.
 */
function PackedRows({
  questions,
  response,
  errorByQuestion,
  readOnly,
  onSet,
}: {
  questions: Question[];
  response: Response;
  errorByQuestion?: Map<string, string> | undefined;
  readOnly: boolean;
  onSet: (id: string, v: unknown) => void;
}) {
  const path = useContext(FieldPathContext);
  return (
    <div className="space-y-5 sm:space-y-4">
      {packIntoRows(questions).map((row, rowIdx) => (
        <div
          key={`row-${rowIdx}`}
          className="flex flex-col gap-5 sm:flex-row sm:flex-wrap sm:gap-4"
        >
          {row.map((q) => (
            <div
              key={q.id}
              className={`min-w-0 ${widthToClass(q.layout?.width)}`}
            >
              <QuestionField
                q={q}
                response={response}
                error={errorByQuestion?.get(path + q.id) ?? null}
                readOnly={readOnly || isReadOnly(q, response)}
                onChange={(v) => onSet(q.id, v)}
                setValue={onSet}
                errorByQuestion={errorByQuestion}
              />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * Static, non-interactive preview of one question's input UI. The
 * designer renders this inline beneath each question card so authors
 * can see what a respondent would actually see without flipping to
 * the Preview tab.
 *
 * The wrapper sets `pointer-events: none` so clicks on the input
 * pass through to the design-view's selection handler instead of
 * activating the radio / button. Also dims slightly to telegraph
 * "this is a preview, not interactive."
 */
export function QuestionPreview({ q }: { q: Question }) {
  const t = useT();
  // Pages, hidden, and group are structural -- nothing to render.
  // Note (text panel) and divider already render on their own.
  if (q.type === 'page' || q.type === 'hidden' || q.type === 'group') {
    return null;
  }
  // Capture-style inputs would either render an empty picker or a
  // message. Show a small badge instead.
  if (
    q.type === 'photo' ||
    q.type === 'audio' ||
    q.type === 'video' ||
    q.type === 'sketch' ||
    q.type === 'file' ||
    q.type === 'signature' ||
    q.type === 'pick-feature' ||
    q.type === 'route' ||
    q.type === 'area-buffer'
  ) {
    const labelKey: Record<string, string> = {
      signature: 'formRuntime.placeholders.signature',
      photo: 'formRuntime.placeholders.photo',
      audio: 'formRuntime.placeholders.audio',
      video: 'formRuntime.placeholders.video',
      sketch: 'formRuntime.placeholders.sketch',
      'pick-feature': 'formRuntime.placeholders.pickFeature',
      route: 'formRuntime.placeholders.route',
      'area-buffer': 'formRuntime.placeholders.areaBuffer',
      file: 'formRuntime.placeholders.file',
    };
    const label = t(labelKey[q.type] ?? 'formRuntime.placeholders.file');
    return (
      <div className="rounded-md border border-dashed border-border bg-surface-2/30 px-3 py-2 text-2xs text-muted">
        {label}
      </div>
    );
  }
  return (
    <div
      className="pointer-events-none select-none opacity-90"
      aria-hidden="true"
    >
      <Input q={q} value={null} readOnly onChange={() => {}} />
    </div>
  );
}

// Per-type input renderers. Native HTML inputs everywhere -- mobile
// pickers come for free.
function Input({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Question;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const fid = useFieldId(q);
  const baseClass =
    'block w-full rounded-md border border-border bg-surface-1 px-3 py-2 text-base text-ink-0 placeholder:text-muted focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60';

  switch (q.type) {
    case 'text':
      return (
        <input
          id={fid}
          type={q.obscured ? 'password' : 'text'}
          inputMode="text"
          value={(value as string) ?? ''}
          maxLength={q.maxLength}
          placeholder={q.placeholder}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value)}
          className={baseClass}
        />
      );
    case 'multiline':
      return (
        <textarea
          id={fid}
          rows={q.rows ?? 3}
          value={(value as string) ?? ''}
          maxLength={q.maxLength}
          placeholder={q.placeholder}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value)}
          className={baseClass}
        />
      );
    case 'email':
      return (
        <input
          id={fid}
          type="email"
          inputMode="email"
          autoComplete="email"
          value={(value as string) ?? ''}
          maxLength={q.maxLength}
          placeholder={q.placeholder}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value)}
          className={baseClass}
        />
      );
    case 'url':
      return (
        <input
          id={fid}
          type="url"
          inputMode="url"
          autoComplete="url"
          value={(value as string) ?? ''}
          maxLength={q.maxLength}
          placeholder={q.placeholder}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value)}
          className={baseClass}
        />
      );
    case 'phone':
      return (
        <input
          id={fid}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          value={(value as string) ?? ''}
          placeholder={q.placeholder}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value)}
          className={baseClass}
        />
      );
    case 'regex':
      return (
        <input
          id={fid}
          type="text"
          value={(value as string) ?? ''}
          maxLength={q.maxLength}
          placeholder={q.placeholder}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value)}
          className={baseClass}
        />
      );
    case 'number':
      return (
        <LocalizedNumberInput
          id={fid}
          value={value === null || value === undefined ? '' : (value as number | string)}
          min={q.min}
          max={q.max}
          disabled={readOnly}
          onChange={onChange}
          className={baseClass}
        />
      );
    case 'integer':
      return (
        <LocalizedNumberInput
          id={fid}
          integer
          value={value === null || value === undefined ? '' : (value as number | string)}
          min={q.min}
          max={q.max}
          disabled={readOnly}
          onChange={onChange}
          className={baseClass}
        />
      );
    case 'boolean':
      return (
        <div className="flex gap-2">
          {[
            { v: true, label: q.trueLabel ?? t('formRuntime.yes') },
            { v: false, label: q.falseLabel ?? t('formRuntime.no') },
          ].map((opt) => (
            <button
              type="button"
              key={String(opt.v)}
              disabled={readOnly}
              onClick={() => onChange(opt.v)}
              className={`h-11 flex-1 rounded-md border text-sm font-medium ${
                value === opt.v
                  ? 'border-accent bg-accent/10 text-accent'
                  : 'border-border bg-surface-1 text-ink-1 hover:bg-surface-2'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      );
    case 'select-one':
      if (q.appearance === 'dropdown') {
        return (
          <select
            id={fid}
            value={(value as string) ?? ''}
            disabled={readOnly}
            onChange={(e) => onChange(e.target.value || null)}
            className={baseClass}
          >
            <option value="">--</option>
            {q.choices.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        );
      }
      return (
        <div className="space-y-1.5">
          {q.choices.map((c) => (
            <label
              key={c.value}
              className={`flex h-11 items-center gap-2 rounded-md border px-3 text-sm ${
                value === c.value
                  ? 'border-accent bg-accent/5'
                  : 'border-border bg-surface-1'
              }`}
            >
              <input
                type="radio"
                name={fid}
                value={c.value}
                checked={value === c.value}
                disabled={readOnly}
                onChange={() => onChange(c.value)}
              />
              <span>{c.label}</span>
            </label>
          ))}
        </div>
      );
    case 'select-many': {
      const arr = (Array.isArray(value) ? (value as string[]) : []);
      return (
        <div className="space-y-1.5">
          {q.choices.map((c) => {
            const checked = arr.includes(c.value);
            return (
              <label
                key={c.value}
                className={`flex h-11 items-center gap-2 rounded-md border px-3 text-sm ${
                  checked ? 'border-accent bg-accent/5' : 'border-border bg-surface-1'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={readOnly}
                  onChange={(e) =>
                    onChange(
                      e.target.checked
                        ? [...arr, c.value]
                        : arr.filter((v) => v !== c.value),
                    )
                  }
                />
                <span>{c.label}</span>
              </label>
            );
          })}
        </div>
      );
    }
    case 'matrix-single':
      return (
        <MatrixSingleInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
    case 'matrix-multi':
      return (
        <MatrixMultiInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
    case 'matrix-dropdown':
      return (
        <MatrixDropdownInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
    case 'matrix-rating':
      return (
        <MatrixRatingInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
    case 'ranking':
      return (
        <RankingInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
    case 'date':
      return (
        <input
          id={fid}
          type="date"
          value={(value as string) ?? ''}
          min={q.min}
          max={q.max}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value || null)}
          className={baseClass}
        />
      );
    case 'time':
      return (
        <input
          id={fid}
          type="time"
          value={(value as string) ?? ''}
          min={q.min}
          max={q.max}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value || null)}
          className={baseClass}
        />
      );
    case 'datetime':
      return (
        <input
          id={fid}
          type="datetime-local"
          value={toLocalInputValue(value)}
          disabled={readOnly}
          onChange={(e) => onChange(fromLocalInputValue(e.target.value))}
          className={baseClass}
        />
      );
    case 'name':
      return <NameInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'address':
      return <AddressInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'photo':
      return <PhotoInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'audio':
      return (
        <MediaCaptureInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
          kind="audio"
        />
      );
    case 'video':
      return (
        <MediaCaptureInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
          kind="video"
        />
      );
    case 'barcode':
      return <BarcodeInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'sketch':
      return <SketchInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'file':
      return <FileInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'image-choice':
      return (
        <ImageChoiceInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
    case 'image-display':
      return <ImageDisplay q={q} />;
    case 'image-hotspot':
      return (
        <ImageHotspotInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
    case 'geopoint':
      return <GeoPointInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    // Every type nothing can capture renders the same placeholder,
    // from the same list the designer and the validator read
    // (UNCAPTURABLE_QUESTION_TYPES). Previously each said something
    // different about a different internal phase plan, which told a
    // respondent nothing and told an author four things.
    //
    // The sentence about not blocking submission matters: a required
    // one used to make the whole form unsubmittable with no way out.
    // It is now skipped by the required check, and saying so here is
    // what stops a respondent hunting for a control that does not
    // exist.
    case 'signature':
      return (
        <SignatureInput
          value={value}
          readOnly={readOnly}
          onChange={onChange}
          labels={{
            aria: t('formRuntime.signatureAria'),
            hint: t('formRuntime.signatureHint'),
            clear: t('formRuntime.clear'),
            signed: t('formRuntime.signatureSigned'),
          }}
        />
      );
    case 'geotrace':
    case 'geoshape':
      return <ShapeInput kind={q.type} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'area-buffer':
      return <BufferInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'pick-feature':
      return <PickFeatureInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'route':
      return <RouteInput q={q} value={value} readOnly={readOnly} onChange={onChange} />;
    case 'rating': {
      const max = q.max ?? 5;
      const cur = typeof value === 'number' ? value : 0;
      return (
        <div className="flex gap-1.5">
          {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
            <button
              type="button"
              key={n}
              disabled={readOnly}
              onClick={() => onChange(n)}
              className={`h-11 w-11 rounded-md border text-lg ${
                n <= cur ? 'border-accent bg-accent/10 text-accent' : 'border-border bg-surface-1'
              }`}
              aria-label={`${n} of ${max}`}
            >
              {q.shape === 'heart' ? '♥' : q.shape === 'thumb' ? '\u{1F44D}' : '★'}
            </button>
          ))}
        </div>
      );
    }
    case 'likert': {
      const points = q.points ?? 5;
      const cur = typeof value === 'number' ? value : 0;
      return (
        <div>
          <div
            className="grid items-center gap-1 rounded-md border border-border bg-surface-1 p-2"
            style={{ gridTemplateColumns: `repeat(${points}, 1fr)` }}
          >
            {Array.from({ length: points }, (_, i) => i + 1).map((n) => (
              <button
                type="button"
                key={n}
                disabled={readOnly}
                onClick={() => onChange(n)}
                className={`flex h-11 items-center justify-center rounded-md border text-sm tabular-nums ${
                  cur === n
                    ? 'border-accent bg-accent/10 text-accent font-medium'
                    : 'border-border bg-surface-1 hover:bg-surface-2'
                }`}
                aria-label={`Point ${n} of ${points}`}
              >
                {n}
              </button>
            ))}
          </div>
          <div className="mt-1 flex items-center justify-between text-2xs text-muted">
            <span>{q.leftLabel ?? ''}</span>
            {q.centerLabel ? <span>{q.centerLabel}</span> : null}
            <span>{q.rightLabel ?? ''}</span>
          </div>
        </div>
      );
    }
    case 'nps': {
      const cur = typeof value === 'number' ? value : -1;
      // NPS scoring: 0..6 detractor (red), 7..8 passive (amber),
      // 9..10 promoter (green). The fill colors track those bands so
      // the respondent's choice maps visually to the score they're
      // giving.
      function bandClass(n: number, selected: boolean): string {
        if (!selected) {
          return 'border-border bg-surface-1 hover:bg-surface-2 text-ink-1';
        }
        if (n <= 6) return 'border-danger bg-danger/15 text-danger font-medium';
        if (n <= 8) return 'border-warn bg-warn/15 text-warn font-medium';
        return 'border-success bg-success/15 text-success font-medium';
      }
      return (
        <div>
          {q.caption ? (
            <p className="mb-1 text-xs text-muted">{q.caption}</p>
          ) : null}
          <div className="grid grid-cols-11 gap-1">
            {Array.from({ length: 11 }, (_, n) => (
              <button
                type="button"
                key={n}
                disabled={readOnly}
                onClick={() => onChange(n)}
                className={`flex h-10 items-center justify-center rounded-md border text-sm tabular-nums ${bandClass(n, cur === n)}`}
                aria-label={`${n}`}
              >
                {n}
              </button>
            ))}
          </div>
          <div className="mt-1 flex justify-between text-2xs text-muted">
            <span>{t('formRuntime.npsLow')}</span>
            <span>{t('formRuntime.npsHigh')}</span>
          </div>
        </div>
      );
    }
    case 'slider': {
      const cur = typeof value === 'number' ? value : q.min;
      return (
        <div>
          <input
            id={fid}
            type="range"
            min={q.min}
            max={q.max}
            step={q.step ?? 1}
            value={cur}
            disabled={readOnly}
            onChange={(e) => onChange(Number(e.target.value))}
            className="h-11 w-full"
          />
          {q.showValue ? (
            <p className="mt-1 text-right text-xs tabular-nums text-muted">{cur}</p>
          ) : null}
        </div>
      );
    }
    case 'calculated':
      return (
        <div className="rounded-md border border-border bg-surface-2/40 px-3 py-2 text-sm text-ink-1">
          {value === null || value === undefined || value === ''
            ? '-'
            : String(value)}
        </div>
      );
    case 'note':
    case 'page':
    case 'group':
    case 'hidden':
      return null;
    case 'divider':
      return (
        <div className="my-1">
          {q.caption ? (
            <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
              {q.caption}
            </p>
          ) : null}
          <hr className="border-border" />
        </div>
      );
    case 'acknowledge':
      return (
        <AcknowledgeInput
          q={q}
          value={value}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
  }
}

/**
 * Photo answer entry. Two shapes supported:
 *
 *   - Uploaded:  { name, mimeType, sizeBytes, url, key }
 *     The capture went straight to MinIO; only the URL travels in
 *     the response JSON. This is the steady-state shape and what
 *     the server stores.
 *
 *   - Pending:   { name, mimeType, sizeBytes, dataUrl }
 *     Capture happened offline. The bytes ride along in IndexedDB
 *     as a data URL until the queue drain step uploads them and
 *     swaps in the URL form.
 *
 * For backward compat with the legacy string-only response shape, a
 * raw string entry is treated as a pending data URL with synthesized
 * metadata. Old submissions still render correctly and roll forward
 * cleanly when next edited.
 */
type PhotoEntry =
  | {
      name: string;
      mimeType: string;
      sizeBytes: number;
      url: string;
      key: string;
    }
  | {
      name: string;
      mimeType: string;
      sizeBytes: number;
      dataUrl: string;
    };

function normalizePhotoValue(value: unknown): PhotoEntry[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item): PhotoEntry | null => {
      if (typeof item === 'string') {
        // Legacy: bare data URL string. Assume image/jpeg so the
        // mime is sane on render; size unknown.
        return {
          name: 'photo',
          mimeType: 'image/jpeg',
          sizeBytes: 0,
          dataUrl: item,
        };
      }
      if (item && typeof item === 'object') {
        const o = item as Record<string, unknown>;
        if (typeof o.url === 'string' && typeof o.key === 'string') {
          return {
            name: typeof o.name === 'string' ? o.name : 'photo',
            mimeType: typeof o.mimeType === 'string' ? o.mimeType : 'image/jpeg',
            sizeBytes: typeof o.sizeBytes === 'number' ? o.sizeBytes : 0,
            url: o.url,
            key: o.key,
          };
        }
        if (typeof o.dataUrl === 'string') {
          return {
            name: typeof o.name === 'string' ? o.name : 'photo',
            mimeType: typeof o.mimeType === 'string' ? o.mimeType : 'image/jpeg',
            sizeBytes: typeof o.sizeBytes === 'number' ? o.sizeBytes : 0,
            dataUrl: o.dataUrl,
          };
        }
      }
      return null;
    })
    .filter((p): p is PhotoEntry => p !== null);
}


/**
 * How a photo question can be filled: straight from the camera, or from
 * the phone's photo library. Two inputs because one `capture` input
 * hides the library on iOS Safari and Android Chrome.
 */
const PHOTO_SOURCES = [
  { id: 'camera', capture: true, Icon: Camera, labelKey: 'formRuntime.photo' },
  { id: 'library', capture: false, Icon: ImageIcon, labelKey: 'formRuntime.photoFromLibrary' },
] as const;

function PhotoInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'photo' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const previews = useContext(LocalPreviewsContext);
  const photos = normalizePhotoValue(value);
  const max = q.maxCount ?? 1;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pickFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files?.[0];
    if (!picked) return;
    // Reset the input so re-selecting the same file fires
    // change again. Without this, picking-then-removing-
    // then-re-picking the same photo silently no-ops.
    e.target.value = '';
    setBusy(true);
    setErr(null);
    try {
      // HEIC from the library becomes JPEG: most browsers can't show HEIC.
      let file: File;
      try {
        file = await photoForUpload(picked);
      } catch {
        setErr(t('formRuntime.photoFormatError'));
        return;
      }
      // Too large to ever upload: refuse it here rather than
      // keep it inline for a drain that can never send it.
      const tooBig = attachmentSizeProblem(file.size, q.maxBytes);
      if (tooBig) {
        setErr(tooBig);
        return;
      }
      // Online path: upload directly to MinIO so the
      // submission JSON stays small. Falls through to the
      // pending-dataUrl path when the failure may pass (no
      // network, 5xx, MinIO down): the queue drain retries.
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        try {
          const uploaded = await uploadFormAttachment(file);
          previews.remember(uploaded.key, file);
          onChange((prev: unknown) => [...normalizePhotoValue(prev), uploaded]);
          return;
        } catch (upErr) {
          setErr(presignErrorText(upErr, t, t('formRuntime.uploadFailedOffline')));
          // Refused for good: keeping it would fail again.
          if (!isRetryableUploadError(upErr)) return;
        }
      }
      const dataUrl = await fileToDataUrl(file);
      onChange((prev: unknown) => [
        ...normalizePhotoValue(prev),
        {
          name: file.name || 'photo',
          mimeType: file.type || 'image/jpeg',
          sizeBytes: file.size,
          dataUrl,
        },
      ]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {photos.map((p, i) => (
          <div
            key={i}
            className="relative h-20 w-20 overflow-hidden rounded-md border border-border bg-surface-2"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={previews.srcFor(p)} alt="" className="h-full w-full object-cover" />
            {!readOnly ? (
              <button
                type="button"
                onClick={() => onChange(photos.filter((_, j) => j !== i))}
                className="absolute right-0 top-0 rounded-bl bg-black/60 p-0.5 text-white"
                aria-label={t('formRuntime.removePhotoAria')}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            ) : null}
          </div>
        ))}
        {!readOnly && photos.length < max
          ? PHOTO_SOURCES.map((source) => (
              <label
                key={source.id}
                className={`flex h-20 w-20 cursor-pointer flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border bg-surface-1 text-center text-xs text-muted hover:bg-surface-2 ${
                  busy ? 'opacity-60' : ''
                }`}
              >
                <source.Icon className="h-5 w-5" />
                {busy ? t('formRuntime.saving') : t(source.labelKey)}
                {/* The camera button asks the phone for the rear camera
                    directly. The library button must NOT carry `capture`:
                    with it, iOS Safari and Android Chrome open only the
                    camera and the person cannot pick an existing photo. */}
                <input
                  type="file"
                  accept="image/*"
                  capture={source.capture ? 'environment' : undefined}
                  className="hidden"
                  disabled={busy}
                  data-photo-source={source.id}
                  onChange={pickFile}
                />
              </label>
            ))
          : null}
      </div>
      {err ? (
        <p className="text-2xs text-warn">{err}</p>
      ) : null}
      <p className="text-2xs text-muted">
        {t('formRuntime.photosOfMax', {
          count: photos.length,
          max,
          unit:
            max === 1
              ? t('formRuntime.photoUnitOne')
              : t('formRuntime.photoUnitOther'),
        })}
      </p>
    </div>
  );
}

/**
 * Audio / video capture (#146). One component handles both kinds
 * because the only thing that varies is the MIME prefix and the
 * playback element. The runtime relies on the device's native
 * recorder when available (`capture` attribute on the file input);
 * desktop browsers fall through to a normal file picker.
 *
 * Response shape: an array of attachment descriptors:
 *   { name; mimeType; sizeBytes; dataUrl; durationSec? }
 *
 * Phase 1 inlines the bytes as a data URL just like FileInput, so
 * the offline outbox can persist without a network round trip;
 * Phase 2 swaps in a MinIO upload step. Soft caps from the schema
 * (maxBytes, maxDurationSec) surface as warnings rather than hard
 * blocks: phones produce wildly different file sizes for short
 * clips and we'd rather let a slightly-over-cap recording through
 * than drop a successful capture on the floor.
 */
function MediaCaptureInput({
  q,
  value,
  readOnly,
  onChange,
  kind,
}: {
  q: Extract<Question, { type: 'audio' | 'video' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
  kind: 'audio' | 'video';
}) {
  const t = useT();
  const fmt = useFormat();
  // A captured clip is in one of two shapes (see PhotoEntry above for
  // the same pattern). Online capture: { ..., url, key }. Offline
  // capture: { ..., dataUrl }. The drain step uploads any pending
  // dataUrl-shaped clips before posting the submission.
  type Clip =
    | {
        name: string;
        mimeType: string;
        sizeBytes: number;
        url: string;
        key: string;
        durationSec?: number;
      }
    | {
        name: string;
        mimeType: string;
        sizeBytes: number;
        dataUrl: string;
        durationSec?: number;
      };
  // An uploaded clip plays from the device's own copy until the
  // submission registers it (see form-local-previews.ts).
  const previews = useContext(LocalPreviewsContext);
  const clipSrc = (c: Clip): string => previews.srcFor(c);
  const clips: Clip[] = Array.isArray(value)
    ? (value as Clip[]).filter(
        (c): c is Clip =>
          c !== null &&
          typeof c === 'object' &&
          (typeof (c as { url?: unknown }).url === 'string' ||
            typeof (c as { dataUrl?: unknown }).dataUrl === 'string') &&
          typeof (c as Clip).mimeType === 'string',
      )
    : [];
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const max = q.maxCount ?? 1;
  const acceptMime = kind === 'audio' ? 'audio/*' : 'video/*';
  const captureLabel =
    kind === 'audio' ? t('formRuntime.audio') : t('formRuntime.video');
  const unitOne =
    kind === 'audio'
      ? t('formRuntime.audioUnitOne')
      : t('formRuntime.videoUnitOne');
  const unitOther =
    kind === 'audio'
      ? t('formRuntime.audioUnitOther')
      : t('formRuntime.videoUnitOther');

  function remove(index: number) {
    if (readOnly) return;
    onChange(clips.filter((_, i) => i !== index));
  }

  // Probe duration after the URL is inlined. Best-effort; if the
  // device or the MIME doesn't expose duration we leave it
  // undefined and the bar shows "size only".
  async function probeDuration(dataUrl: string): Promise<number | undefined> {
    return new Promise((resolve) => {
      const el = document.createElement(kind);
      el.preload = 'metadata';
      // Neither event is guaranteed for a detached element (data
      // saver, a stalled request), and the clip was only attached once
      // this resolved, so the input stayed busy for ever. The length
      // is optional; give up on it after a few seconds.
      const timer = window.setTimeout(() => {
        cleanup();
        resolve(undefined);
      }, PROBE_TIMEOUT_MS);
      const cleanup = () => {
        window.clearTimeout(timer);
        el.removeEventListener('loadedmetadata', loaded);
        el.removeEventListener('error', errored);
      };
      const loaded = () => {
        cleanup();
        resolve(Number.isFinite(el.duration) ? el.duration : undefined);
      };
      const errored = () => {
        cleanup();
        resolve(undefined);
      };
      el.addEventListener('loadedmetadata', loaded);
      el.addEventListener('error', errored);
      el.src = dataUrl;
    });
  }

  return (
    <div className="space-y-2">
      <ul className="space-y-2">
        {clips.map((c, i) => (
          <li
            key={i}
            className="rounded-md border border-border bg-surface-1 p-2"
          >
            {kind === 'video' ? (
              <video
                src={clipSrc(c)}
                controls
                className="max-h-48 w-full rounded bg-black"
              />
            ) : (
              <audio src={clipSrc(c)} controls className="w-full" />
            )}
            <div className="mt-1 flex items-center justify-between text-2xs text-muted">
              <span className="truncate">
                {c.name}
                {' · '}
                {fmt.number(Math.round(c.sizeBytes / 1024))} KB
                {typeof c.durationSec === 'number'
                  ? ` · ${c.durationSec.toFixed(1)}s`
                  : null}
              </span>
              {!readOnly ? (
                <button
                  type="button"
                  onClick={() => remove(i)}
                  className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                  aria-label={t('formRuntime.removeMediaAria', {
                    kind: captureLabel,
                  })}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {!readOnly && clips.length < max ? (
        <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-dashed border-border bg-surface-1 px-3 text-xs text-ink-1 hover:bg-surface-2">
          {kind === 'audio' ? (
            <Mic className="h-3.5 w-3.5" />
          ) : (
            <VideoIcon className="h-3.5 w-3.5" />
          )}
          {captureLabel}
          <input
            type="file"
            accept={acceptMime}
            // Hint to mobile that the user wants to record. Desktop
            // browsers ignore `capture` and fall back to file pick.
            capture={kind === 'video' ? 'environment' : undefined}
            className="hidden"
            disabled={busy}
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              e.target.value = '';
              const tooBig = attachmentSizeProblem(file.size, q.maxBytes);
              if (tooBig) {
                setErr(tooBig);
                return;
              }
              setBusy(true);
              setErr(null);
              try {
                // Online: upload to MinIO, store url. Offline or a
                // failure that may pass: fall back to dataUrl, queue
                // uploads it on drain. Same pattern as PhotoInput.
                if (typeof navigator !== 'undefined' && navigator.onLine) {
                  try {
                    const uploaded = await uploadFormAttachment(file);
                    // Probe duration from the local copy: the uploaded
                    // url answers 404 until the submission registers it.
                    const local = previews.remember(uploaded.key, file);
                    const durationSec = await probeDuration(local);
                    const next: Clip = {
                      ...uploaded,
                      ...(typeof durationSec === 'number'
                        ? { durationSec }
                        : {}),
                    };
                    onChange((prev: unknown) => [...asArray(prev), next]);
                    return;
                  } catch (upErr) {
                    setErr(presignErrorText(upErr, t, t('formRuntime.uploadFailedOffline')));
                    if (!isRetryableUploadError(upErr)) return;
                  }
                }
                const dataUrl = await fileToDataUrl(file);
                const durationSec = await probeDuration(dataUrl);
                const next: Clip = {
                  name: file.name || kind,
                  mimeType: file.type || acceptMime,
                  sizeBytes: file.size,
                  dataUrl,
                  ...(typeof durationSec === 'number' ? { durationSec } : {}),
                };
                onChange((prev: unknown) => [...asArray(prev), next]);
              } finally {
                setBusy(false);
              }
            }}
          />
        </label>
      ) : null}
      {err ? (
        <p className="text-2xs text-warn">{err}</p>
      ) : null}
      <p className="text-2xs text-muted">
        {t('formRuntime.clipsOfMax', {
          count: clips.length,
          max,
          unit: max === 1 ? unitOne : unitOther,
        })}
        {typeof q.maxDurationSec === 'number'
          ? t('formRuntime.suggestedCap', { sec: q.maxDurationSec })
          : null}
      </p>
    </div>
  );
}

/**
 * Barcode / QR capture (#147). Phase 1 ships the manual-entry
 * fallback only: a plain text field that respondents can type into,
 * plus a hint that hardware scanners (USB / Bluetooth) input via
 * keyboard so they "just work" for warehouse / asset workflows
 * without us bundling a decoder yet. Phases 2+ add camera-based
 * decoding via BarcodeDetector / zxing-wasm.
 *
 * Response: a string (or null when empty).
 */
function BarcodeInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'barcode' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const fid = useFieldId(q);
  const v = typeof value === 'string' ? value : '';
  const formats = q.formats?.length
    ? q.formats.join(' / ')
    : t('formRuntime.barcodeAnyFormat');
  return (
    <div className="space-y-1.5">
      <input
        id={fid}
        type="text"
        inputMode="text"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        value={v}
        disabled={readOnly}
        placeholder={t('formRuntime.barcodePlaceholder')}
        onChange={(e) => onChange(e.target.value || null)}
        className="h-11 w-full rounded-md border border-border bg-surface-1 px-3 font-mono text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60"
      />
      <p className="text-2xs text-muted">
        {t('formRuntime.barcodeHint', { formats })}
      </p>
    </div>
  );
}

/**
 * Sketch canvas (#147). Free-form drawing with mouse / pen / touch.
 * Distinguished from Signature by being multi-stroke and optionally
 * sitting on top of a reference image (a floor plan, an aerial
 * tile, an annotated diagram).
 *
 * The respondent draws; the canvas is exported as a PNG data URL on
 * each stroke end and pushed to the response. Cleared via a single
 * "Clear" button. Phase 1 supports a single ink color (black) and
 * a fixed stroke width; per-stroke color / width controls land in
 * a Phase 2 polish pass.
 *
 * Response: PNG data URL (or null when blank).
 */
function SketchInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'sketch' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const canvasRef = useMemo<{
    el: HTMLCanvasElement | null;
    drawing: boolean;
    last: { x: number; y: number } | null;
    /** The data URL this canvas last emitted. */
    emitted: string | null;
    /** Bumped per repaint so a slow image load from an older one
     *  cannot paint over a newer one. */
    paint: number;
  }>(() => ({ el: null, drawing: false, last: null, emitted: null, paint: 0 }), []);
  const aspect = q.aspectRatio ?? 16 / 9;
  const initial = typeof value === 'string' ? value : null;

  // Paint the existing value (and optional background image) when
  // the canvas is mounted or when the underlying value reference
  // changes. Re-running on every render would clobber an in-progress
  // stroke; we depend on the saved value only.
  useEffect(() => {
    const c = canvasRef.el;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    // Our own stroke coming back as the value: the canvas already
    // shows it. Repainting cleared the canvas after every stroke and
    // reloaded it asynchronously, so a stroke begun meanwhile was
    // painted over and could be lost from the next export.
    if (initial !== null && initial === canvasRef.emitted) return;
    canvasRef.paint += 1;
    const paint = canvasRef.paint;
    const current = () => canvasRef.paint === paint;
    const drawSaved = () => {
      if (!initial || !current()) return;
      const img = new Image();
      img.onload = () => {
        if (current()) ctx.drawImage(img, 0, 0, c.width, c.height);
      };
      img.src = initial;
    };
    ctx.clearRect(0, 0, c.width, c.height);
    if (q.backgroundImageUrl) {
      const bg = new Image();
      bg.crossOrigin = 'anonymous';
      bg.onload = () => {
        if (!current()) return;
        ctx.drawImage(bg, 0, 0, c.width, c.height);
        drawSaved();
      };
      // A background that fails to load must not hide the sketch.
      bg.onerror = drawSaved;
      bg.src = q.backgroundImageUrl;
    } else {
      drawSaved();
    }
    // The element ref is stable across renders; we explicitly want
    // to re-init only when the saved value or the background URL
    // changes. The disable-comment below silences the missing-deps
    // warning for canvasRef (it's a memo, not a state).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial, q.backgroundImageUrl]);

  function pointerToCanvas(e: React.PointerEvent<HTMLCanvasElement>): {
    x: number;
    y: number;
  } {
    const c = canvasRef.el;
    if (!c) return { x: 0, y: 0 };
    const rect = c.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * c.width,
      y: ((e.clientY - rect.top) / rect.height) * c.height,
    };
  }

  function start(e: React.PointerEvent<HTMLCanvasElement>) {
    if (readOnly) return;
    canvasRef.drawing = true;
    canvasRef.last = pointerToCanvas(e);
    (e.target as HTMLCanvasElement).setPointerCapture(e.pointerId);
  }

  function move(e: React.PointerEvent<HTMLCanvasElement>) {
    if (readOnly || !canvasRef.drawing) return;
    const c = canvasRef.el;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const next = pointerToCanvas(e);
    if (canvasRef.last) {
      ctx.strokeStyle = '#111827';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(canvasRef.last.x, canvasRef.last.y);
      ctx.lineTo(next.x, next.y);
      ctx.stroke();
    }
    canvasRef.last = next;
  }

  function end() {
    if (!canvasRef.drawing) return;
    canvasRef.drawing = false;
    canvasRef.last = null;
    const c = canvasRef.el;
    if (!c) return;
    const url = c.toDataURL('image/png');
    canvasRef.emitted = url;
    onChange(url);
  }

  function clear() {
    const c = canvasRef.el;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    if (q.backgroundImageUrl) {
      // Re-paint the background so the canvas isn't blank-blank.
      const bg = new Image();
      bg.crossOrigin = 'anonymous';
      bg.onload = () => ctx.drawImage(bg, 0, 0, c.width, c.height);
      bg.src = q.backgroundImageUrl;
    }
    onChange(null);
  }

  // Use a 1024-wide internal buffer; the CSS `aspect-ratio` keeps
  // the rendered box correctly proportioned no matter the container
  // width. 1024px gives a sketch with enough fidelity to be useful
  // when zoomed but is small enough to keep PNG payloads under a
  // few hundred KB at typical line densities.
  const w = 1024;
  const h = Math.round(w / aspect);

  return (
    <div className="space-y-2">
      <canvas
        ref={(el) => {
          canvasRef.el = el;
        }}
        width={w}
        height={h}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onPointerLeave={end}
        style={{ aspectRatio: String(aspect), touchAction: 'none' }}
        className="block w-full cursor-crosshair rounded-md border border-border bg-surface-1"
      />
      {!readOnly ? (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={clear}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface-1 px-2.5 text-xs font-medium text-ink-1 hover:bg-surface-2"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('formRuntime.clear')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Composite name input. Renders one labeled <input> per requested
 * component; lays them out in a responsive grid that collapses on
 * mobile. The `prefix` and `suffix` cells stay narrow when shown.
 */
/**
 * Image-choice: a grid of clickable thumbnails. Single or multi
 * select per `q.multi`. The whole tile is the click target so
 * touch users don't have to hit a small radio.
 */
/**
 * Acknowledgement: long-form text plus a required checkbox. When
 * the user checks the box the runtime stamps an ISO timestamp into
 * the response so the system has an audit trail of when consent
 * was given. Unchecking clears the timestamp.
 */
function AcknowledgeInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'acknowledge' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const fmt = useFormat();
  const checked =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Boolean((value as { acknowledged?: unknown }).acknowledged)
      : false;
  const at =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as { at?: unknown }).at
      : undefined;

  function set(nextChecked: boolean) {
    if (readOnly) return;
    if (nextChecked) {
      // Keep the words that were on screen with the stamp, so an owner
      // who edits the text later cannot change what was agreed to. A
      // record that stays ticked through an edit keeps its own snapshot
      // (this runs only when the box is toggled).
      onChange({
        acknowledged: true,
        at: new Date().toISOString(),
        body: q.body,
        agreeLabel: q.agreeLabel ?? t('formRuntime.agreeDefault'),
      });
    } else {
      onChange({ acknowledged: false });
    }
  }

  return (
    <div className="space-y-2">
      <div className="rounded-md border border-border bg-surface-2/30 p-3 text-sm text-ink-1 whitespace-pre-line">
        {q.body}
      </div>
      <label className="flex items-start gap-2 rounded-md border border-border bg-surface-1 p-3 text-sm">
        <input
          type="checkbox"
          checked={checked}
          disabled={readOnly}
          onChange={(e) => set(e.target.checked)}
          className="mt-0.5"
        />
        <span>
          <span>{q.agreeLabel ?? t('formRuntime.agreeDefault')}</span>
          {checked && typeof at === 'string' ? (
            <span className="ml-2 text-2xs text-muted">
              ({fmt.dateTime(at)})
            </span>
          ) : null}
        </span>
      </label>
    </div>
  );
}

/**
 * Generic file upload. Captures attachments as `{ name, mimeType,
 * sizeBytes, dataUrl }` so the offline outbox can persist them
 * without an immediate network upload. Phase 2 swaps the data URL
 * for a MinIO object key once the server-side pipeline lands.
 */
function FileInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'file' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  // Same dual shape as PhotoInput / MediaCaptureInput. Uploaded
  // attachments carry url+key; offline-pending ones carry dataUrl.
  type Attachment =
    | {
        name: string;
        mimeType: string;
        sizeBytes: number;
        url: string;
        key: string;
      }
    | {
        name: string;
        mimeType: string;
        sizeBytes: number;
        dataUrl: string;
      };
  const files: Attachment[] = Array.isArray(value)
    ? (value as Attachment[]).filter(
        (f): f is Attachment =>
          f !== null &&
          typeof f === 'object' &&
          typeof (f as Attachment).name === 'string' &&
          (typeof (f as { url?: unknown }).url === 'string' ||
            typeof (f as { dataUrl?: unknown }).dataUrl === 'string'),
      )
    : [];
  const max = q.maxCount ?? 1;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    if (readOnly) return;
    // Copy the list before resetting the input: clearing `value`
    // empties the live FileList, and nothing was ever attached.
    const picked = Array.from(e.target.files ?? []);
    if (picked.length === 0) return;
    e.target.value = '';
    setBusy(true);
    setErr(null);
    try {
      const next: Attachment[] = files.slice();
      for (const f of picked) {
        if (next.length >= max) break;
        const tooBig = attachmentSizeProblem(f.size, q.maxBytes);
        if (tooBig) {
          setErr(tooBig);
          continue;
        }
        // Online: upload to MinIO and store URL. Offline or a failure
        // that may pass: queue with dataUrl; drain retries the upload.
        let added = false;
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const uploaded = await uploadFormAttachment(f);
            next.push(uploaded);
            added = true;
          } catch (upErr) {
            setErr(presignErrorText(upErr, t, t('formRuntime.uploadFailedOffline')));
            if (!isRetryableUploadError(upErr)) continue;
          }
        }
        if (!added) {
          // eslint-disable-next-line no-await-in-loop
          const dataUrl = await fileToDataUrl(f);
          next.push({
            name: f.name,
            mimeType: f.type || 'application/octet-stream',
            sizeBytes: f.size,
            dataUrl,
          });
        }
      }
      onChange(next);
    } finally {
      setBusy(false);
    }
  }

  function remove(idx: number) {
    if (readOnly) return;
    onChange(files.filter((_, i) => i !== idx));
  }

  return (
    <div className="space-y-2">
      {files.length > 0 ? (
        <ul className="space-y-1">
          {files.map((f, i) => (
            <li
              key={i}
              className="flex items-center gap-2 rounded-md border border-border bg-surface-1 px-3 py-2 text-sm"
            >
              <span className="flex-1 truncate" title={f.name}>
                {f.name}
              </span>
              <span className="text-2xs text-muted">{formatBytes(f.sizeBytes)}</span>
              {!readOnly ? (
                <button
                  type="button"
                  onClick={() => remove(i)}
                  className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                  aria-label={t('formRuntime.removeFileAria')}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {!readOnly && files.length < max ? (
        <label
          className={`inline-flex h-10 cursor-pointer items-center gap-2 rounded-md border border-dashed border-border bg-surface-1 px-3 text-sm text-ink-1 hover:bg-surface-2 ${
            busy ? 'opacity-60' : ''
          }`}
        >
          <Plus className="h-4 w-4 text-muted" />
          <span>
            {busy ? t('formRuntime.saving') : t('formRuntime.addFile')}
          </span>
          <input
            type="file"
            className="sr-only"
            accept={q.accept}
            disabled={busy}
            onChange={onPick}
          />
        </label>
      ) : null}
      {err ? <p className="text-2xs text-warn">{err}</p> : null}
      <p className="text-2xs text-muted">
        {t('formRuntime.filesOfMax', {
          count: files.length,
          max,
          unit:
            max === 1
              ? t('formRuntime.fileUnitOne')
              : t('formRuntime.fileUnitOther'),
        })}
      </p>
    </div>
  );
}

function ImageChoiceInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'image-choice' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const multi = Boolean(q.multi);
  const arr: string[] = Array.isArray(value) ? (value as string[]) : [];
  const single: string | null = typeof value === 'string' ? value : null;

  function toggle(v: string) {
    if (readOnly) return;
    if (multi) {
      onChange(arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
    } else {
      onChange(single === v ? null : v);
    }
  }

  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
      {q.choices.map((c) => {
        const selected = multi ? arr.includes(c.value) : single === c.value;
        return (
          <button
            type="button"
            key={c.value}
            onClick={() => toggle(c.value)}
            disabled={readOnly}
            className={`group flex flex-col overflow-hidden rounded-md border text-left text-xs ${
              selected
                ? 'border-accent ring-2 ring-accent/40'
                : 'border-border hover:border-accent/50'
            }`}
          >
            <div className="aspect-square w-full bg-surface-2 sm:aspect-4/3">
              {c.imageUrl ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={c.imageUrl}
                  alt={c.alt ?? c.label}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-2xs text-muted">
                  No image
                </div>
              )}
            </div>
            <div
              className={`px-2 py-1.5 ${selected ? 'bg-accent/10 text-accent' : 'bg-surface-1 text-ink-1'}`}
            >
              {c.label}
            </div>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Image-display: a static image embed. No value captured. Used as
 * instructional content; the runtime walker treats this as a
 * non-input question.
 */
function ImageDisplay({
  q,
}: {
  q: Extract<Question, { type: 'image-display' }>;
}) {
  if (!q.imageUrl) {
    return (
      <div className="rounded-md border border-dashed border-border bg-surface-2/30 p-4 text-center text-xs text-muted">
        No image set.
      </div>
    );
  }
  return (
    <figure className="overflow-hidden rounded-md border border-border bg-surface-1">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={q.imageUrl}
        alt={q.alt ?? q.label}
        className="block h-auto w-full object-contain"
      />
      {q.caption ? (
        <figcaption className="border-t border-border bg-surface-2/40 px-3 py-1.5 text-2xs text-muted">
          {q.caption}
        </figcaption>
      ) : null}
    </figure>
  );
}

/**
 * Image-hotspot: respondent clicks one or more points on the
 * reference image. Coordinates are stored as fractions of the
 * image's natural size so they survive resizes.
 */
function ImageHotspotInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'image-hotspot' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const points: { x: number; y: number }[] = Array.isArray(value)
    ? (value as { x: number; y: number }[]).filter(
        (p): p is { x: number; y: number } =>
          p !== null &&
          typeof p === 'object' &&
          typeof (p as { x: unknown }).x === 'number' &&
          typeof (p as { y: unknown }).y === 'number',
      )
    : [];
  const max = q.maxPoints ?? 1;

  function addPoint(e: React.MouseEvent<HTMLDivElement>) {
    if (readOnly) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    if (max <= 1) {
      onChange([{ x, y }]);
    } else {
      const next = [...points, { x, y }];
      onChange(next.slice(-max));
    }
  }

  function clearPoints() {
    if (readOnly) return;
    onChange([]);
  }

  if (!q.imageUrl) {
    return (
      <div className="rounded-md border border-dashed border-border bg-surface-2/30 p-4 text-center text-xs text-muted">
        Set an image URL in the question Properties to enable hotspot
        capture.
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div
        onClick={addPoint}
        className="relative inline-block w-full cursor-crosshair overflow-hidden rounded-md border border-border bg-surface-1"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={q.imageUrl}
          alt={q.alt ?? q.label}
          className="block h-auto w-full select-none object-contain"
          draggable={false}
        />
        {points.map((p, i) => (
          <div
            key={i}
            style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }}
            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
          >
            <div className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-2xs font-medium text-accent-foreground shadow-xs">
              {i + 1}
            </div>
          </div>
        ))}
      </div>
      <div className="flex items-center justify-between text-2xs text-muted">
        <span>
          {t('formRuntime.pointsOfMax', {
            count: points.length,
            max,
            unit:
              max === 1
                ? t('formRuntime.pointUnitOne')
                : t('formRuntime.pointUnitOther'),
          })}
        </span>
        {!readOnly && points.length > 0 ? (
          <button
            type="button"
            onClick={clearPoints}
            className="rounded-md border border-border bg-surface-1 px-2 py-1 text-xs hover:bg-surface-2"
          >
            {t('formRuntime.clear')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function NameInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'name' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const components = q.components ?? ['first', 'last'];
  const map: Record<string, string> =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string>)
      : {};

  function set(component: string, raw: string) {
    const next = { ...map };
    if (raw === '') delete next[component];
    else next[component] = raw;
    onChange(Object.keys(next).length === 0 ? null : next);
  }

  // Two-column on sm+: prefix / first / middle / last / suffix in a
  // sane shape. We use a 6-col grid where prefix/suffix span 1, the
  // name cells span 2.
  function spanFor(c: string): string {
    if (c === 'prefix' || c === 'suffix') return 'sm:col-span-1';
    return 'sm:col-span-2';
  }

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-6">
      {components.map((c) => (
        <label key={c} className={`flex flex-col gap-1 ${spanFor(c)}`}>
          <span className="text-2xs text-muted">
            {labelForNameComponent(c)}
          </span>
          <input
            type="text"
            value={map[c] ?? ''}
            disabled={readOnly}
            autoComplete={
              c === 'first'
                ? 'given-name'
                : c === 'last'
                  ? 'family-name'
                  : c === 'middle'
                    ? 'additional-name'
                    : c === 'prefix'
                      ? 'honorific-prefix'
                      : c === 'suffix'
                        ? 'honorific-suffix'
                        : 'off'
            }
            onChange={(e) => set(c, e.target.value)}
            className="h-11 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
        </label>
      ))}
    </div>
  );
}

/**
 * Composite postal address input. Components are rendered in a
 * sensible form layout (street1/2 stack full-width, city/region/postal
 * share a row on sm+, country full-width).
 */
function AddressInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'address' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const components =
    q.components ?? ['street1', 'street2', 'city', 'region', 'postal', 'country'];
  const map: Record<string, string> =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string>)
      : {};

  function set(component: string, raw: string) {
    const next = { ...map };
    if (raw === '') delete next[component];
    else next[component] = raw;
    onChange(Object.keys(next).length === 0 ? null : next);
  }

  // Map component to its grid placement. We use a 6-col grid:
  // street1, street2, country: full row
  // city: 3, region: 2, postal: 1 -- the standard US-style row.
  function spanFor(c: string): string {
    if (c === 'street1' || c === 'street2' || c === 'country') {
      return 'sm:col-span-6';
    }
    if (c === 'city') return 'sm:col-span-3';
    if (c === 'region') return 'sm:col-span-2';
    if (c === 'postal') return 'sm:col-span-1';
    return 'sm:col-span-6';
  }

  function autoFor(c: string): string {
    switch (c) {
      case 'street1':
        return 'address-line1';
      case 'street2':
        return 'address-line2';
      case 'city':
        return 'address-level2';
      case 'region':
        return 'address-level1';
      case 'postal':
        return 'postal-code';
      case 'country':
        return 'country-name';
      default:
        return 'off';
    }
  }

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-6">
      {components.map((c) => (
        <label key={c} className={`flex flex-col gap-1 ${spanFor(c)}`}>
          <span className="text-2xs text-muted">
            {labelForAddressComponent(c)}
          </span>
          <input
            type="text"
            value={map[c] ?? ''}
            disabled={readOnly}
            autoComplete={autoFor(c)}
            onChange={(e) => set(c, e.target.value)}
            className="h-11 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
        </label>
      ))}
    </div>
  );
}

/**
 * A path or an area: the map to draw it on, with the labels in the portal's language, units that follow the reader's
 * saved choice or the browser's region (like the readers), and the device's location as a way to add a point.
 */
function ShapeInput({
  kind,
  value,
  readOnly,
  onChange,
}: {
  kind: 'geotrace' | 'geoshape';
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const locale = useLocale();
  // The unit system reads the browser, so it is set after the first paint: the server-rendered form cannot know it.
  const [system, setSystem] = useState<'metric' | 'imperial'>('metric');
  useEffect(() => setSystem(profileUnitSystem()), []);
  const labels = {
    mapLabel: t(kind === 'geotrace' ? 'shapeInput.mapPath' : 'shapeInput.mapArea'),
    hint: t('shapeInput.hint'),
    undo: t('shapeInput.undo'),
    clear: t('shapeInput.clear'),
    useLocation: t('shapeInput.useLocation'),
    addCenter: t('shapeInput.addCenter'),
    offline: t('shapeInput.offline'),
    pointsText: (n: number) => t('shapeInput.points', { n }),
    noPoints: t('shapeInput.noPoints'),
    needMore: t(kind === 'geotrace' ? 'shapeInput.needPath' : 'shapeInput.needArea'),
    full: t('shapeInput.full'),
    mapFailed: t('shapeInput.mapFailed'),
  };
  const locate = (): Promise<LngLat> =>
    new Promise((resolve, reject) => {
      if (geolocationBlock() === 'insecure-context') {
        reject(new Error(t('common.geolocationInsecure')));
        return;
      }
      if (!('geolocation' in navigator)) {
        reject(new Error(t('formRuntime.geolocationUnsupported')));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve([pos.coords.longitude, pos.coords.latitude]),
        (e) =>
          reject(new Error(isInsecureGeolocationMessage(e.message) ? t('common.geolocationInsecure') : e.message)),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
      );
    });
  return (
    <ShapeMapPicker
      kind={kind}
      value={value}
      readOnly={readOnly}
      onChange={onChange}
      labels={labels}
      system={system}
      locale={locale}
      locate={locate}
    />
  );
}

/** An area buffer: a point and a distance, with the map to place it on (the server draws the stored polygon). */
/**
 * Before the person fills in the form: a required pick-a-feature question whose layer they cannot open can never be
 * answered by them, so say so now and tell them who can fix it (the form's owner shares the layer).
 */
function PickSourceNotice({ form }: { form: FormSchema }) {
  const t = useT();
  // "Required" is not enforced for this type until the field apps can answer it, so the notice would only worry people.
  const enforced = !UNCAPTURABLE_QUESTION_TYPES.has('pick-feature');
  const needed = (enforced ? [...walkQuestions(form)] : []).filter(
    (q): q is Extract<Question, { type: 'pick-feature' }> => q.type === 'pick-feature' && q.required !== undefined && q.required !== false,
  );
  const key = needed.map((q) => `${q.id}:${q.sourceItemId}`).join('|');
  const [blocked, setBlocked] = useState<string[]>([]);
  useEffect(() => {
    if (needed.length === 0) return;
    const controller = new AbortController();
    void (async () => {
      const out: string[] = [];
      for (const q of needed) {
        try {
          const res = q.sourceItemId ? await fetch(`/api/portal/items/${encodeURIComponent(q.sourceItemId)}`, { signal: controller.signal }) : null;
          if (!res || res.status === 403 || res.status === 404) out.push(q.label || q.id);
        } catch {
          // A network failure says nothing about access: the question shows its own message.
        }
      }
      if (!controller.signal.aborted) setBlocked(out);
    })();
    return () => controller.abort();
    // `key` stands for the questions that matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (blocked.length === 0) return null;
  return (
    <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 px-3 py-2 text-sm text-danger">
      {t('pickFeatureInput.blocked', { questions: blocked.join(', ') })}
    </p>
  );
}

function PickFeatureInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'pick-feature' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const labels = {
    mapLabel: t('pickFeatureInput.map'),
    hint: t('pickFeatureInput.hint'),
    searchLabel: t('pickFeatureInput.searchLabel'),
    searchPlaceholder: t('pickFeatureInput.searchPlaceholder'),
    none: t('pickFeatureInput.none'),
    clear: t('pickFeatureInput.clear'),
    noResults: t('pickFeatureInput.noResults'),
    unavailable: t('pickFeatureInput.unavailable'),
    noSource: t('pickFeatureInput.noSource'),
    several: t('pickFeatureInput.several'),
    sourceFailed: t('pickFeatureInput.sourceFailed'),
    searchFailed: t('pickFeatureInput.searchFailed'),
    mapFailed: t('pickFeatureInput.mapFailed'),
    offline: t('pickFeatureInput.offline'),
    chosen: (name: string) => t('pickFeatureInput.chosen', { name }),
    unnamed: t('pickFeatureInput.unnamed'),
  };
  return (
    <PickFeaturePicker
      value={value}
      readOnly={readOnly}
      onChange={onChange}
      labels={labels}
      sourceItemId={q.sourceItemId}
      sourceLayerKey={q.sourceLayerKey}
    />
  );
}

function BufferInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'area-buffer' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [system, setSystem] = useState<'metric' | 'imperial'>('metric');
  useEffect(() => setSystem(profileUnitSystem()), []);
  const max = bufferMax(q.maxDistanceMeters);
  const labels = {
    mapLabel: t('bufferInput.map'),
    hint: t('bufferInput.hint'),
    clear: t('shapeInput.clear'),
    useLocation: t('bufferInput.useLocation'),
    setCenter: t('bufferInput.setCenter'),
    offline: t('bufferInput.offline'),
    noPoint: t('bufferInput.noPoint'),
    aboutText: (distance: string) => t('bufferInput.about', { distance }),
    distance: t('bufferInput.distance'),
    distanceUnit: (s: 'metric' | 'imperial') => (s === 'imperial' ? t('bufferInput.feet') : t('bufferInput.metres')),
    mapFailed: t('shapeInput.mapFailed'),
    unreadable: t('bufferInput.unreadable'),
    tooFar: (maxText: string) => t('bufferInput.tooFar', { max: maxText }),
    tooNear: (minText: string) => t('bufferInput.tooNear', { min: minText }),
    badDistance: t('bufferInput.badDistance'),
    lockedChanged: (d: string) => t('bufferInput.lockedChanged', { distance: d }),
    accuracy: (a: string) => t('bufferInput.accuracy', { accuracy: a }),
  };
  const locate = (): Promise<{ point: [number, number]; accuracyM?: number }> =>
    new Promise((resolve, reject) => {
      if (geolocationBlock() === 'insecure-context') {
        reject(new Error(t('common.geolocationInsecure')));
        return;
      }
      if (!('geolocation' in navigator)) {
        reject(new Error(t('formRuntime.geolocationUnsupported')));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ point: [pos.coords.longitude, pos.coords.latitude], accuracyM: pos.coords.accuracy }),
        (e) =>
          reject(new Error(isInsecureGeolocationMessage(e.message) ? t('common.geolocationInsecure') : e.message)),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
      );
    });
  return (
    <BufferMapPicker
      value={value}
      readOnly={readOnly}
      onChange={onChange}
      labels={labels}
      system={system}
      locale={locale}
      startMeters={bufferStart(q.defaultDistanceMeters, max)}
      maxMeters={max}
      lockDistance={q.lockDistance === true}
      lockedMeters={bufferLockedMeters(q)}
      locate={locate}
    />
  );
}

/** A route: numbered stops and a way of travelling, with the map to plan it on (the portal draws the stored line). */
function RouteInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'route' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const formItemId = useContext(FormIdContext);
  const [system, setSystem] = useState<'metric' | 'imperial'>('metric');
  useEffect(() => setSystem(profileUnitSystem()), []);
  // Whether the portal can draw road routes: when it cannot, the stops are kept and shown as straight lines.
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    void fetchTravelAvailable(ac.signal).then(setAvailable);
    return () => ac.abort();
  }, []);
  const max = routeMax(q.maxWaypoints);
  const min = routeMin(q.minWaypoints, max);
  const offered = offeredProfiles(q.profiles, available ? ['auto', 'pedestrian', 'bicycle'] : []);
  // With no routing the way of travelling does not matter yet, but the choice is kept for when the line is drawn.
  const choices = offered.length > 0 ? offered : offeredProfiles(q.profiles, ['auto', 'pedestrian', 'bicycle']);
  const labels = {
    mapLabel: t('routeInput.map'),
    hint: t('routeInput.hint'),
    clear: t('shapeInput.clear'),
    useLocation: t('routeInput.useLocation'),
    setCenter: t('routeInput.setCenter'),
    offline: t('routeInput.offline'),
    noStops: t('routeInput.noStops'),
    mapFailed: t('shapeInput.mapFailed'),
    unreadable: t('routeInput.unreadable'),
    stop: (n: number) => t('routeInput.stop', { n }),
    moveUp: (n: number) => t('routeInput.moveUp', { n }),
    moveDown: (n: number) => t('routeInput.moveDown', { n }),
    moveToCenter: (n: number) => t('routeInput.moveToCenter', { n }),
    stopsLabel: t('routeInput.stops'),
    remove: (n: number) => t('routeInput.remove', { n }),
    travelBy: t('routeInput.travelBy'),
    profile: (p: 'auto' | 'pedestrian' | 'bicycle') => t(`routeInput.${p}`),
    preview: t('routeInput.preview'),
    previewing: t('routeInput.previewing'),
    previewFailed: t('routeInput.previewFailed'),
    roadFigures: (distance: string, time: string) => t('routeInput.roadFigures', { distance, time }),
    straightFigures: (distance: string) => t('routeInput.straightFigures', { distance }),
    stateEngine: t('routeInput.stateEngine'),
    statePending: t('routeInput.statePending'),
    stateStraight: t('routeInput.stateStraight'),
    drawnOnSave: t('routeInput.drawnOnSave'),
    tooMany: (n: number) => t('routeInput.tooMany', { max: n }),
    accuracy: (a: string) => t('routeInput.accuracy', { accuracy: a }),
    minutes: (n: number) => t('routeInput.minutes', { n }),
    hours: (h: number, m: number) => t('routeInput.hours', { h, m }),
  };
  const preview = available
    ? async (state: { stops: Array<[number, number]>; profile: string }) => {
        const res = await fetch('/api/portal/routing/route', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          // A public form has no sign-in: the portal lets the preview through only for a route question of a public form.
          body: JSON.stringify({ waypoints: state.stops, profile: state.profile, ...(formItemId ? { formId: formItemId, questionId: q.id } : {}) }),
        });
        if (!res.ok) {
          let message = '';
          try {
            message = String(((await res.json()) as { message?: unknown }).message ?? '');
          } catch {
            // The answer was not JSON: the caller says it in its own words.
          }
          throw new Error(res.status === 403 || res.status === 422 || res.status === 400 ? message : '');
        }
        const body = (await res.json()) as { geometry?: { coordinates?: unknown }; distanceMeters?: unknown; durationSec?: unknown };
        const coordinates = body.geometry?.coordinates;
        if (!Array.isArray(coordinates) || typeof body.distanceMeters !== 'number' || typeof body.durationSec !== 'number') throw new Error('');
        return { coordinates: coordinates as Array<[number, number]>, meters: body.distanceMeters, seconds: body.durationSec };
      }
    : null;
  const locate = (): Promise<{ point: [number, number]; accuracyM?: number }> =>
    new Promise((resolve, reject) => {
      if (geolocationBlock() === 'insecure-context') {
        reject(new Error(t('common.geolocationInsecure')));
        return;
      }
      if (!('geolocation' in navigator)) {
        reject(new Error(t('formRuntime.geolocationUnsupported')));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ point: [pos.coords.longitude, pos.coords.latitude], accuracyM: pos.coords.accuracy }),
        (e) =>
          reject(new Error(isInsecureGeolocationMessage(e.message) ? t('common.geolocationInsecure') : e.message)),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
      );
    });
  return (
    <RouteMapPicker
      value={value}
      readOnly={readOnly}
      onChange={onChange}
      labels={labels}
      system={system}
      locale={locale}
      min={min}
      max={max}
      offered={choices}
      startProfile={routeStartProfile(q.profile, choices)}
      preview={preview}
      locate={locate}
    />
  );
}

function GeoPointInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'geopoint' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const point = (value as { lat: number; lng: number; accuracy?: number } | null) ?? null;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // `map` mode offers nothing but the map, so when the map cannot load
  // the respondent falls back to GPS and typed coordinates instead of
  // being left with no way to answer.
  const [mapFailed, setMapFailed] = useState(false);
  const mapOnlyFailed = q.capture === 'map' && mapFailed;

  function capture() {
    if (geolocationBlock() === 'insecure-context') {
      setErr(t('common.geolocationInsecure'));
      return;
    }
    if (!('geolocation' in navigator)) {
      setErr(t('formRuntime.geolocationUnsupported'));
      return;
    }
    setBusy(true);
    setErr(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        onChange({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
        });
        setBusy(false);
      },
      (e) => {
        setErr(
          isInsecureGeolocationMessage(e.message)
            ? t('common.geolocationInsecure')
            : e.message,
        );
        setBusy(false);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    );
  }

  return (
    <div className="space-y-2">
      {point ? (
        <div className="rounded-md border border-border bg-surface-1 px-3 py-2 text-sm text-ink-1">
          <p className="font-mono text-xs">
            {point.lat.toFixed(6)}, {point.lng.toFixed(6)}
          </p>
          {point.accuracy !== undefined ? (
            <p className="text-2xs text-muted">
              ± {point.accuracy.toFixed(0)} m
            </p>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted">{t('formRuntime.noLocationYet')}</p>
      )}
      {!readOnly &&
      (q.capture === 'auto' ||
        q.capture === 'gps' ||
        q.capture === undefined ||
        mapOnlyFailed) ? (
        <button
          type="button"
          onClick={capture}
          disabled={busy}
          className="inline-flex h-11 items-center gap-2 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPin className="h-4 w-4" />}
          {point
            ? t('formRuntime.recapture')
            : t('formRuntime.captureLocation')}
        </button>
      ) : null}
      {/* `map` is tap-to-place only; `auto` (the default) offers GPS
          first and the map for when the respondent is reporting a
          spot they are not standing on, or has no fix. */}
      {q.capture === 'map' || q.capture === 'auto' || q.capture === undefined ? (
        <GeoPointMapPicker
          value={point}
          readOnly={readOnly}
          onChange={(v) => {
            setErr(null);
            onChange(v);
          }}
          ariaLabel={t('formRuntime.mapPickerAria')}
          hint={t('formRuntime.mapPickerHint')}
          onFailed={() => setMapFailed(true)}
        />
      ) : null}
      {mapOnlyFailed ? (
        <p className="text-xs text-muted">{t('formRuntime.mapPickerFailed')}</p>
      ) : null}
      {!readOnly && (q.capture === 'manual' || mapOnlyFailed) ? (
        <ManualCoordinates point={point} onChange={onChange} />
      ) : null}
      {err ? <p className="text-xs text-danger">{err}</p> : null}
    </div>
  );
}

/**
 * Typed latitude and longitude. The text of each field is kept as
 * typed, and a point is written only when both parse (null otherwise);
 * see parseManualPoint for what went wrong when each keystroke wrote
 * Number(text). A point set elsewhere (GPS, the map) refills them.
 */
function ManualCoordinates({
  point,
  onChange,
}: {
  point: { lat: number; lng: number } | null;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const [lat, setLat] = useState(point ? String(point.lat) : '');
  const [lng, setLng] = useState(point ? String(point.lng) : '');
  const pointLat = point?.lat;
  const pointLng = point?.lng;
  useEffect(() => {
    if (pointLat === undefined || pointLng === undefined) return;
    setLat((cur) => (Number(cur) === pointLat && cur.trim() !== '' ? cur : String(pointLat)));
    setLng((cur) => (Number(cur) === pointLng && cur.trim() !== '' ? cur : String(pointLng)));
  }, [pointLat, pointLng]);
  const emit = (nextLat: string, nextLng: string) => {
    onChange(parseManualPoint(nextLat, nextLng));
  };
  const cls =
    'block h-11 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30';
  return (
    <div className="grid grid-cols-2 gap-2">
      <input
        type="number"
        placeholder={t('formRuntime.latitude')}
        value={lat}
        onChange={(e) => {
          setLat(e.target.value);
          emit(e.target.value, lng);
        }}
        className={cls}
      />
      <input
        type="number"
        placeholder={t('formRuntime.longitude')}
        value={lng}
        onChange={(e) => {
          setLng(e.target.value);
          emit(lat, e.target.value);
        }}
        className={cls}
      />
    </div>
  );
}

/**
 * Matrix (single choice per row). On desktop renders as a CSS grid
 * with column headers across the top and row labels down the left.
 * On mobile (< sm breakpoint) collapses to a stack: each row shows
 * its label, then the choices below as full-width radio buttons --
 * cramped grid cells are unusable on a phone.
 */
function MatrixSingleInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'matrix-single' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const fid = useFieldId(q);
  const map: Record<string, string> =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string>)
      : {};

  function set(rowId: string, col: string | null) {
    const next = { ...map };
    if (col === null) delete next[rowId];
    else next[rowId] = col;
    onChange(next);
  }

  return (
    <div>
      {/* Desktop: grid */}
      <div className="hidden sm:block">
        <div
          className="grid items-center gap-x-2 gap-y-1 overflow-x-auto rounded-md border border-border bg-surface-1 p-2 text-sm"
          style={{
            gridTemplateColumns: `minmax(8rem, 1.4fr) repeat(${q.columns.length}, minmax(5rem, 1fr))`,
          }}
        >
          <div />
          {q.columns.map((c) => (
            <div
              key={c.value}
              className="px-1 text-center text-2xs font-medium text-muted"
            >
              {c.label}
            </div>
          ))}
          {q.rows.map((row, idx) => (
            <MatrixSingleRow
              key={row.id}
              groupName={fid}
              row={row}
              columns={q.columns}
              selected={map[row.id] ?? null}
              odd={idx % 2 === 1}
              readOnly={readOnly}
              onChange={(col) => set(row.id, col)}
            />
          ))}
        </div>
      </div>

      {/* Mobile: stacked rows */}
      <div className="space-y-3 sm:hidden">
        {q.rows.map((row) => (
          <fieldset key={row.id} className="rounded-md border border-border bg-surface-1 p-2">
            <legend className="px-1 text-sm font-medium text-ink-1">
              {row.label}
            </legend>
            <div className="mt-1 space-y-1">
              {q.columns.map((c) => {
                const selected = map[row.id] === c.value;
                return (
                  <label
                    key={c.value}
                    className={`flex h-10 items-center gap-2 rounded-md border px-3 text-sm ${
                      selected
                        ? 'border-accent bg-accent/5'
                        : 'border-border bg-surface-1'
                    }`}
                  >
                    <input
                      type="radio"
                      name={`${fid}__${row.id}`}
                      value={c.value}
                      checked={selected}
                      disabled={readOnly}
                      onChange={() => set(row.id, c.value)}
                    />
                    <span>{c.label}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
    </div>
  );
}

function MatrixSingleRow({
  groupName,
  row,
  columns,
  selected,
  odd,
  readOnly,
  onChange,
}: {
  /** Scopes the row's radio name to its question (and instance). Every
   *  matrix starts with rows row_1, row_2..., so a name built from the
   *  row alone joined two matrices into one radio group. */
  groupName: string;
  row: { id: string; label: string };
  columns: { value: string; label: string }[];
  selected: string | null;
  odd: boolean;
  readOnly: boolean;
  onChange: (col: string) => void;
}) {
  return (
    <>
      <div
        className={`px-2 py-2 text-sm text-ink-1 ${odd ? 'bg-surface-2/40' : ''}`}
      >
        {row.label}
      </div>
      {columns.map((c) => (
        <div
          key={c.value}
          className={`flex items-center justify-center py-2 ${odd ? 'bg-surface-2/40' : ''}`}
        >
          <input
            type="radio"
            name={`${groupName}__${row.id}`}
            value={c.value}
            checked={selected === c.value}
            disabled={readOnly}
            onChange={() => onChange(c.value)}
            aria-label={c.label}
          />
        </div>
      ))}
    </>
  );
}

/**
 * Matrix (multi choice per row). Same layout as MatrixSingleInput
 * but each cell is a checkbox and the per-row response is an array.
 */
function MatrixMultiInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'matrix-multi' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const map: Record<string, string[]> =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string[]>)
      : {};

  function toggle(rowId: string, col: string) {
    const raw = map[rowId];
    const arr: string[] = Array.isArray(raw) ? raw : [];
    const next = arr.includes(col)
      ? arr.filter((v) => v !== col)
      : [...arr, col];
    const out = { ...map };
    if (next.length === 0) delete out[rowId];
    else out[rowId] = next;
    onChange(out);
  }

  return (
    <div>
      {/* Desktop: grid */}
      <div className="hidden sm:block">
        <div
          className="grid items-center gap-x-2 gap-y-1 overflow-x-auto rounded-md border border-border bg-surface-1 p-2 text-sm"
          style={{
            gridTemplateColumns: `minmax(8rem, 1.4fr) repeat(${q.columns.length}, minmax(5rem, 1fr))`,
          }}
        >
          <div />
          {q.columns.map((c) => (
            <div
              key={c.value}
              className="px-1 text-center text-2xs font-medium text-muted"
            >
              {c.label}
            </div>
          ))}
          {q.rows.map((row, idx) => {
            const odd = idx % 2 === 1;
            const raw = map[row.id];
            const arr: string[] = Array.isArray(raw) ? raw : [];
            return (
              <Fragment key={row.id}>
                <div
                  className={`px-2 py-2 text-sm text-ink-1 ${odd ? 'bg-surface-2/40' : ''}`}
                >
                  {row.label}
                </div>
                {q.columns.map((c) => (
                  <div
                    key={c.value}
                    className={`flex items-center justify-center py-2 ${odd ? 'bg-surface-2/40' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={arr.includes(c.value)}
                      disabled={readOnly}
                      onChange={() => toggle(row.id, c.value)}
                      aria-label={`${row.label}: ${c.label}`}
                    />
                  </div>
                ))}
              </Fragment>
            );
          })}
        </div>
      </div>

      {/* Mobile: stacked rows */}
      <div className="space-y-3 sm:hidden">
        {q.rows.map((row) => {
          const raw = map[row.id];
          const arr: string[] = Array.isArray(raw) ? raw : [];
          return (
            <fieldset
              key={row.id}
              className="rounded-md border border-border bg-surface-1 p-2"
            >
              <legend className="px-1 text-sm font-medium text-ink-1">
                {row.label}
              </legend>
              <div className="mt-1 space-y-1">
                {q.columns.map((c) => {
                  const checked = arr.includes(c.value);
                  return (
                    <label
                      key={c.value}
                      className={`flex h-10 items-center gap-2 rounded-md border px-3 text-sm ${
                        checked
                          ? 'border-accent bg-accent/5'
                          : 'border-border bg-surface-1'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={readOnly}
                        onChange={() => toggle(row.id, c.value)}
                      />
                      <span>{c.label}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Matrix dropdown: each cell is a per-column dropdown. Renders as a
 * grid on desktop and as one fieldset per row on mobile.
 */
function MatrixDropdownInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'matrix-dropdown' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const map: Record<string, Record<string, string>> =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, Record<string, string>>)
      : {};

  function setCell(rowId: string, colValue: string, choice: string | null) {
    const rowMap: Record<string, string> = { ...(map[rowId] ?? {}) };
    if (choice === null || choice === '') delete rowMap[colValue];
    else rowMap[colValue] = choice;
    const out = { ...map };
    if (Object.keys(rowMap).length === 0) delete out[rowId];
    else out[rowId] = rowMap;
    onChange(out);
  }

  return (
    <div>
      <div className="hidden sm:block">
        <div
          className="grid items-center gap-x-2 gap-y-1 overflow-x-auto rounded-md border border-border bg-surface-1 p-2 text-sm"
          style={{
            gridTemplateColumns: `minmax(8rem, 1.4fr) repeat(${q.columns.length}, minmax(7rem, 1fr))`,
          }}
        >
          <div />
          {q.columns.map((c) => (
            <div
              key={c.value}
              className="px-1 text-center text-2xs font-medium text-muted"
            >
              {c.label}
            </div>
          ))}
          {q.rows.map((row, idx) => {
            const odd = idx % 2 === 1;
            const rowMap = map[row.id] ?? {};
            return (
              <Fragment key={row.id}>
                <div
                  className={`px-2 py-2 text-sm text-ink-1 ${odd ? 'bg-surface-2/40' : ''}`}
                >
                  {row.label}
                </div>
                {q.columns.map((c) => (
                  <div
                    key={c.value}
                    className={`px-1 py-1 ${odd ? 'bg-surface-2/40' : ''}`}
                  >
                    <select
                      value={rowMap[c.value] ?? ''}
                      disabled={readOnly}
                      onChange={(e) =>
                        setCell(row.id, c.value, e.target.value || null)
                      }
                      className="block h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs"
                    >
                      <option value="">--</option>
                      {c.choices.map((ch) => (
                        <option key={ch.value} value={ch.value}>
                          {ch.label}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </Fragment>
            );
          })}
        </div>
      </div>

      <div className="space-y-3 sm:hidden">
        {q.rows.map((row) => {
          const rowMap = map[row.id] ?? {};
          return (
            <fieldset
              key={row.id}
              className="rounded-md border border-border bg-surface-1 p-2"
            >
              <legend className="px-1 text-sm font-medium text-ink-1">
                {row.label}
              </legend>
              <div className="mt-1 space-y-2">
                {q.columns.map((c) => (
                  <label key={c.value} className="block text-xs">
                    <span className="mb-0.5 block text-muted">{c.label}</span>
                    <select
                      value={rowMap[c.value] ?? ''}
                      disabled={readOnly}
                      onChange={(e) =>
                        setCell(row.id, c.value, e.target.value || null)
                      }
                      className="block h-10 w-full rounded-md border border-border bg-surface-1 px-2 text-sm"
                    >
                      <option value="">--</option>
                      {c.choices.map((ch) => (
                        <option key={ch.value} value={ch.value}>
                          {ch.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            </fieldset>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Matrix rating: each row gets the same rating widget. Useful for
 * scoring a list of items on a shared scale.
 */
function MatrixRatingInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'matrix-rating' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const map: Record<string, number> =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, number>)
      : {};
  const max = q.max ?? 5;
  const icon =
    q.shape === 'heart' ? '♥' : q.shape === 'thumb' ? '\u{1F44D}' : '★';

  function set(rowId: string, n: number) {
    const out = { ...map };
    out[rowId] = n;
    onChange(out);
  }

  return (
    <div className="space-y-2 rounded-md border border-border bg-surface-1 p-2">
      {q.rows.map((row, idx) => {
        const cur = map[row.id] ?? 0;
        const odd = idx % 2 === 1;
        return (
          <div
            key={row.id}
            className={`flex flex-col items-start justify-between gap-1 rounded-sm px-2 py-2 sm:flex-row sm:items-center ${odd ? 'bg-surface-2/40' : ''}`}
          >
            <span className="text-sm text-ink-1">{row.label}</span>
            <div className="flex gap-1">
              {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
                <button
                  type="button"
                  key={n}
                  disabled={readOnly}
                  onClick={() => set(row.id, n)}
                  className={`h-9 w-9 rounded-md border text-base ${
                    n <= cur
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-border bg-surface-1'
                  }`}
                  aria-label={`${row.label}: ${n} of ${max}`}
                >
                  {icon}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Ranking: drag-to-reorder on desktop with a fallback up / down
 * arrow per item. Mobile users tap the arrows; the grip is a hint
 * but not strictly required. Choices not yet ranked appear in a
 * second list and can be promoted into the ordered set.
 */
function RankingInput({
  q,
  value,
  readOnly,
  onChange,
}: {
  q: Extract<Question, { type: 'ranking' }>;
  value: unknown;
  readOnly: boolean;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  // A value that is not one of the choices any more (the author removed it) stays in the list, so the person can see
  // why the engine refuses the answer and take it out.
  const ranked = rankedValues(value);
  const rankedSet = new Set(ranked);
  const unranked = q.choices.filter((c) => !rankedSet.has(c.value));

  // Said to screen readers after a change, since nothing else tells them where an item went.
  const [said, setSaid] = useState('');

  function rank(value: string) {
    if (rankedSet.has(value)) return;
    const max = q.maxRanked ?? q.choices.length;
    if (ranked.length >= max) return;
    onChange([...ranked, value]);
    setSaid(t('formRuntime.rankMoved', { label: labelFor(value), position: ranked.length + 1, total: ranked.length + 1 }));
  }

  function unrank(value: string) {
    onChange(ranked.filter((v) => v !== value));
  }

  function move(from: number, to: number) {
    const next = moveRankedItem(ranked, from, to);
    onChange(next);
    const v = ranked[from]!;
    setSaid(t('formRuntime.rankMoved', { label: labelFor(v), position: next.indexOf(v) + 1, total: next.length }));
  }

  function onDragStart(e: React.DragEvent<HTMLLIElement>, idx: number) {
    if (readOnly) return;
    e.dataTransfer.setData('text/x-rank-index', String(idx));
    e.dataTransfer.effectAllowed = 'move';
  }

  function onDrop(e: React.DragEvent<HTMLLIElement>, dropIdx: number) {
    if (readOnly) return;
    const raw = e.dataTransfer.getData('text/x-rank-index');
    if (!raw) return;
    const fromIdx = Number(raw);
    if (Number.isNaN(fromIdx) || fromIdx === dropIdx) return;
    onChange(moveRankedItem(ranked, fromIdx, dropIdx));
    e.preventDefault();
  }

  function labelFor(v: string): string {
    return q.choices.find((c) => c.value === v)?.label ?? v;
  }
  // Until the pick list is here (or when it never was) the values are shown as they are, with nothing to change: a
  // value cannot be called removed, or moved, or taken out, by a list nobody has seen.
  const known = rankingChoicesKnown(q);
  function isRemovedChoice(v: string): boolean {
    return isRemovedRankedValue(q, v);
  }

  return (
    <div className="space-y-2">
      <p className="sr-only" role="status" aria-live="polite">
        {said}
      </p>
      <div className="rounded-md border border-border bg-surface-1 p-2">
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted">
          {t('formRuntime.ranked')}
        </p>
        {ranked.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted">
            {t('formRuntime.rankingEmpty')}
          </p>
        ) : (
          <ol className="space-y-1">
            {ranked.map((v, i) => (
              <li
                key={v}
                draggable={!readOnly && known}
                onDragStart={(e) => onDragStart(e, i)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => onDrop(e, i)}
                className={`flex items-center gap-2 rounded-md border border-border bg-surface-2/30 px-2 py-1.5 text-sm ${
                  readOnly ? '' : 'cursor-grab active:cursor-grabbing'
                }`}
              >
                {!readOnly && known ? (
                  <GripVertical
                    className="h-3.5 w-3.5 shrink-0 text-muted"
                    aria-hidden="true"
                  />
                ) : null}
                <span className="w-5 text-xs tabular-nums text-muted">{i + 1}.</span>
                <span className="flex-1 truncate">{labelFor(v)}</span>
                {isRemovedChoice(v) ? (
                  <span className="shrink-0 text-2xs text-danger">
                    {t('formRuntime.rankingChoiceRemoved')}
                  </span>
                ) : null}
                {/* Drag and drop does not work on touch screens, so
                    these are the way to reorder on a phone. */}
                {!readOnly && known ? (
                  <>
                    <button
                      type="button"
                      disabled={i === 0}
                      onClick={() => move(i, i - 1)}
                      className="rounded p-1 text-muted hover:bg-surface-2 hover:text-ink-1 disabled:opacity-30"
                      aria-label={t('formRuntime.rankUpAria', { label: labelFor(v) })}
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={i === ranked.length - 1}
                      onClick={() => move(i, i + 1)}
                      className="rounded p-1 text-muted hover:bg-surface-2 hover:text-ink-1 disabled:opacity-30"
                      aria-label={t('formRuntime.rankDownAria', { label: labelFor(v) })}
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </>
                ) : null}
                {!readOnly && known ? (
                  <button
                    type="button"
                    onClick={() => unrank(v)}
                    className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                    aria-label={t('formRuntime.removeFromRankingAria', { label: labelFor(v) })}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </div>
      {unranked.length > 0 ? (
        <div className="rounded-md border border-dashed border-border bg-surface-2/30 p-2">
          <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted">
            {t('formRuntime.available')}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {unranked.map((c) => (
              <button
                type="button"
                key={c.value}
                disabled={readOnly}
                onClick={() => rank(c.value)}
                aria-label={t('formRuntime.rankAddAria', { label: c.label })}
                className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface-1 px-2 text-xs hover:bg-surface-2"
              >
                <Plus className="h-3 w-3 text-muted" />
                {c.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ---- helpers ----------------------------------------------------

/** How long to wait for a clip's length before attaching it without one. */
const PROBE_TIMEOUT_MS = 3000;

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

interface Page {
  pageQuestion: Question | null;
  questions: Question[];
}

function splitIntoPages(form: FormSchema): Page[] {
  const pages: Page[] = [];
  let current: Page = { pageQuestion: null, questions: [] };
  for (const q of form.questions) {
    if (q.type === 'page') {
      if (current.questions.length > 0) pages.push(current);
      current = { pageQuestion: q, questions: [] };
    } else {
      current.questions.push(q);
    }
  }
  pages.push(current);
  return pages;
}

/** The top-level question an error path such as `insp[1].result` is under. */
function topLevelId(path: string): string {
  const cut = path.search(/[[.]/);
  return cut < 0 ? path : path.slice(0, cut);
}

function collectIdsOnPage(page: Page): Set<string> {
  const ids = new Set<string>();
  function walk(q: Question) {
    ids.add(q.id);
    if (q.type === 'group') q.children.forEach(walk);
  }
  page.questions.forEach(walk);
  return ids;
}

export { packIntoRows };

export function widthToClass(width: string | undefined): string {
  // Tailwind: mobile collapses to w-full; sm: applies the fractional
  // basis. We use `basis-` so flexbox does the wrapping inside the
  // `flex-wrap` parent.
  switch (width) {
    case 'half':
      return 'w-full sm:basis-[calc(50%-0.5rem)]';
    case 'third':
      return 'w-full sm:basis-[calc(33.333%-0.667rem)]';
    case 'two-thirds':
      return 'w-full sm:basis-[calc(66.666%-0.333rem)]';
    case 'quarter':
      return 'w-full sm:basis-[calc(25%-0.75rem)]';
    case 'three-quarters':
      return 'w-full sm:basis-[calc(75%-0.25rem)]';
    case 'full':
    default:
      return 'w-full';
  }
}

// Re-export for designer / runtime consumers.
export { walkQuestions };
