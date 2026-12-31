// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import {
  isStaleItemSave,
  useGuardedItemPatch,
  withExpectedUpdatedAt,
} from '@/lib/item-version';
import { useFormat } from '@/lib/i18n/format';
import { startingFormTitle } from '@/lib/form-title';
import { profileUnitSystem } from '@/lib/profile-units';
import { useT } from '@/lib/i18n/locale-context';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignLeft,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Calculator,
  Calendar,
  CalendarClock,
  Camera,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Crosshair,
  Database,
  Download,
  Eye,
  EyeOff,
  FileText,
  Grid3x3,
  GripVertical,
  Hash,
  Home,
  Image,
  Inbox,
  Link,
  ListOrdered,
  ListChecks,
  Loader2,
  Mail,
  MapPin,
  Mic,
  Minus,
  Pencil,
  Phone,
  Plus,
  Regex,
  ScanLine,
  Search,
  ShieldCheck,
  Save,
  Sliders,
  SplitSquareHorizontal,
  Square,
  Star,
  Text as TextIcon,
  ToggleLeft,
  Trash2,
  Type,
  Upload,
  User,
  Video,
  Workflow,
  X,
} from 'lucide-react';
import {
  collectIds,
  CURRENT_FORM_SCHEMA_VERSION,
  defaultQuestion,
  emptyForm,
  fromImportEnvelope,
  importXlsForm,
  parseExportEnvelope,
  routeProfileOf,
  QUESTION_TYPES,
  isUncapturable,
  suggestExportFilename,
  suggestQuestionId,
  toExportEnvelope,
  MAX_BUFFER_DISTANCE_M,
  uniqueQuestionId,
  type Choice,
  type Expression,
  type FormSchema,
  type Question,
  type QuestionId,
  type QuestionType,
  type XlsFormWorkbook,
} from '@gratis-gis/form-schema';
import { useConfirm } from '@/components/dialog-provider';
import { LogicReviewPanel } from './logic-review-panel';
import { BuilderShell } from '@/components/builder-shell/builder-shell';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  ExternalLink,
  LayoutGrid,
  Map as MapIcon,
  Play,
  Settings as SettingsIcon,
  UserCircle,
  Wrench,
} from 'lucide-react';
import { PickMapDialog } from '../editor/pick-map-dialog';
import {
  FormRuntime,
  QuestionPreview,
  packIntoRows,
  widthToClass,
} from '@/components/form-runtime';
import { RegexQuestionFields } from './regex-builder';
import { SubmissionReceipts } from './submission-receipts';
import { apiErrorMessage, parseApiError } from '@/lib/api-error';
import {
  COMPARISON_OPERATOR_SPECS,
  DEFAULT_ROW,
  composeExpression,
  decomposeExpression,
  treeFromExpression,
  treeToExpression,
  type ComparisonOp,
  type ConditionRow,
  type Rule,
  type RuleTree,
} from '@/lib/form-designer-conditions';
import {
  mergeQuestionFields,
  questionToFeatureField,
  type RawFeatureField,
} from '@/lib/form-designer-columns';
import {
  findById,
  isLayoutType,
  savedFormLink,
  withFormLink,
  withFormSettings,
  unboundRepeatGroups,
  moveInTree,
  mutateContainer,
  removeFromTreeKeepingIds,
  renameQuestionInForm,
  shareRowInTree,
  uniquifyQuestionIds,
  updateInTree,
  visibilityCycleOf,
  type ShareRowSource,
} from '@/lib/form-designer-tree';

interface Props {
  itemId: string;
  /** The item's own title: a form with none of its own starts with it, not "Untitled form". */
  itemTitle?: string;
  /** The item's updatedAt as loaded; guards saves against a newer one. */
  updatedAt?: string;
  initial: FormSchema | null;
  canEdit: boolean;
}

/**
 * Three-panel form designer (#131 / #141). Survey123-style layout:
 * palette / canvas / properties; a Preview tab swaps the canvas with
 * the live runtime so authors can sanity-check what respondents see.
 *
 * Tree model: questions live in a tree -- top-level array on the
 * form, plus `children` arrays on `group` questions. Every state
 * mutation (add / update / remove / move) takes a "container path":
 * `null` for the top level, or a group's question id. The Canvas is
 * a recursive component that renders the tree with proper drop
 * zones at each level so users can drop into a group, not just on
 * the top-level list.
 *
 * Drag-drop: HTML5 native (no extra deps). Drop targets stop event
 * propagation so a drop on a row doesn't double-fire on the parent
 * container. Tap-to-add is preserved for touch devices where DnD is
 * unreliable. Each row also has up/down buttons for same-container
 * reorder on touch (HTML5 DnD does not work on iOS Safari).
 *
 * Layer import: a "Start from a data layer" entry point on the
 * empty canvas (and a button always available in the form-level
 * properties panel) opens a picker, fetches the layer's columns,
 * and seeds the form with one question per column at compatible
 * types. Each generated question has `bindTo.column` set so the
 * Field-mode runtime can map submissions back to the layer
 * automatically.
 */
export function FormDesigner({ itemId, itemTitle, initial, canEdit, updatedAt }: Props) {
  const patchItem = useGuardedItemPatch(itemId, updatedAt);
  const t = useT();
  const fmt = useFormat();
  const confirmDialog = useConfirm();
  const [form, setForm] = useState<FormSchema>(() => {
    const title = startingFormTitle(initial?.title, itemTitle);
    return initial ? { ...initial, title } : emptyForm(itemId, title);
  });
  const [selectedId, setSelectedId] = useState<QuestionId | null>(null);
  const [tab, setTab] = useState<'design' | 'preview' | 'responses'>('design');
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [layerSchema, setLayerSchema] = useState<LayerSchema | null>(null);
  // Set by Unlink until a save carries it to the server. A save that
  // simply omits the link keeps the stored one, so unlinking has to
  // be said explicitly.
  const unlinkRequested = useRef(false);

  // Whenever the linked layer changes (initial load + import + unlink),
  // refresh our copy of the layer's full schema (parent columns +
  // related tables) so the canvas can render per-question link status
  // correctly even for questions inside related-table groups. Failure
  // is non-fatal: the designer still works, just without the colored
  // "matched / new column" badges.
  useEffect(() => {
    if (!form.linkedLayerId) {
      setLayerSchema(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const s = await fetchLayerSchema(form.linkedLayerId!, form.linkedLayerKey);
        if (!cancelled) setLayerSchema(s);
      } catch {
        if (!cancelled) setLayerSchema(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [form.linkedLayerId, form.linkedLayerKey]);

  // Selection key is a question id, but `null` means "nothing
  // selected" -- NOT empty string. Don't truthy-check `selectedId`
  // here: an empty string is a valid (if transient) id while the
  // user is actively editing the Question id field, and falling back
  // to null hides the entire properties panel mid-edit (#324). The
  // ID input is buffered locally in Properties so the form's
  // question.id never actually goes empty, but the selection
  // function still has to be tolerant of any non-null string.
  const selected = useMemo(
    () => (selectedId !== null ? findById(form.questions, selectedId) : null),
    [form.questions, selectedId],
  );

  /**
   * Add a fresh question. `containerId === null` puts it at the end
   * of the top-level questions; a non-null id puts it at the end of
   * that group's children.
   */
  const addQuestion = useCallback(
    (
      type: QuestionType,
      containerId: QuestionId | null = null,
      index?: number,
    ) => {
      const baseId = suggestQuestionId(type);
      setForm((f) => {
        const id = uniqueQuestionId(f, baseId);
        const q = defaultQuestion(type, id);
        // Insert at `index` when given (drop between two existing
        // questions); otherwise append to the container's end.
        const next = mutateContainer(f, containerId, (list) => {
          if (index === undefined || index >= list.length) {
            return [...list, q];
          }
          return [...list.slice(0, Math.max(0, index)), q, ...list.slice(index)];
        });
        // schedule selection on the next tick so the freshly-added
        // question is selectable immediately
        queueMicrotask(() => setSelectedId(id));
        return next;
      });
    },
    [],
  );

  const updateQuestion = useCallback(
    (id: QuestionId, patch: Partial<Question>) => {
      setForm((f) => updateInTree(f, id, (q) => ({ ...q, ...patch } as Question)));
    },
    [],
  );

  const removeQuestion = useCallback((id: QuestionId) => {
    setForm((f) => removeFromTreeKeepingIds(f, id));
    setSelectedId(null);
  }, []);

  /**
   * Move an existing question. Supports the three transitions:
   *
   *   - reorder within the same container
   *   - move from top-level into a group's children
   *   - move from a group's children to top-level (drop on a top-
   *     level question or the empty footer)
   *
   * Drops on the dragged question itself are no-ops.
   */
  const moveQuestion = useCallback(
    (
      sourceId: QuestionId,
      target: { containerId: QuestionId | null; index: number },
    ) => {
      setForm((f) => {
        // Guard: refuse to land an already-repeating group (or a
        // group that contains any descendant repeating group) inside
        // an attachment group's subtree. The data model treats one
        // attachment row as one repeat instance, so a repeating group
        // here would imply attachment-of-attachment, which we don't
        // support. Silently stripping the repeat would surprise the
        // user; we surface an error instead and leave the form
        // untouched.
        if (
          containerIsInAttachmentSubtree(f, target.containerId, layerSchema)
        ) {
          const src = findById(f.questions, sourceId);
          if (src && groupContainsRepeat(src)) {
            setError(t('formDesigner.errors.moveRepeatInAttachment'));
            return f;
          }
        }
        setError(null);
        return moveInTree(f, sourceId, target);
      });
    },
    [layerSchema, t],
  );

  /**
   * "Share a row with this question" gesture. Triggered by dropping
   * a tile (new from palette OR an existing question being reordered)
   * directly onto another question's card body. Auto-balances the
   * widths of all questions in that row to the next equal fraction:
   *
   *   target alone  -> 1/2 + 1/2
   *   target in 2   -> 1/3 + 1/3 + 1/3
   *   target in 3   -> 1/4 + 1/4 + 1/4 + 1/4
   *   target in 4   -> row is full; new tile starts a new row at
   *                     full width below the target
   *
   * Same-row reorder (the dragged question is already in the target's
   * row) is treated as a plain reorder; widths stay as-is.
   */
  const shareRowWith = useCallback(
    (targetId: QuestionId, src: ShareRowSource) => {
      setForm((f) => {
        // Same attachment-subtree rule as moveQuestion: this path
        // used to skip it.
        const out = shareRowInTree(
          f,
          targetId,
          src,
          (moved, containerId) =>
            containerIsInAttachmentSubtree(f, containerId, layerSchema) &&
            groupContainsRepeat(moved),
        );
        if (out.refused) {
          setError(t('formDesigner.errors.moveRepeatInAttachment'));
          return f;
        }
        const selectId = out.selectId;
        if (selectId !== undefined) queueMicrotask(() => setSelectedId(selectId));
        return out.form;
      });
    },
    [layerSchema, t],
  );

  async function save() {
    if (!canEdit) return;
    setSaving(true);
    setError(null);
    try {
      // On a layer the form was linked to (not its own paired layer),
      // a repeat group's rows can only go into a related table it is
      // bound to. Refuse the save rather than keep those rows only
      // inside the parent row without saying so.
      if (form.linkedLayerId) {
        const layer = await fetchItemOrThrow(form.linkedLayerId).catch(() => null);
        if (layer && !(layer.tags ?? []).includes('form-paired')) {
          const ids = new Set(
            (Array.isArray(layer.data?.layers) ? layer.data.layers : [])
              .map((l) => l.id)
              .filter((id): id is string => typeof id === 'string'),
          );
          const unbound = unboundRepeatGroups(
            form.questions,
            ids,
            form.linkedLayerKey ?? 'submissions',
          );
          if (unbound.length > 0) {
            setError(
              t('formDesigner.errors.repeatGroupUnbound', {
                groups: unbound.map((g) => `"${g}"`).join(', '),
              }),
            );
            return;
          }
        }
      }
      const unlinking = unlinkRequested.current && !form.linkedLayerId;
      const res = await patchItem({
        data: unlinking
          ? { ...form, linkedLayerId: null, linkedLayerKey: null }
          : form,
      });
      if (isStaleItemSave(res)) {
        setError(t('common.itemChangedElsewhere'));
        return;
      }
      if (!res.ok) throw new Error(await apiErrorMessage(res));
      if (unlinking) unlinkRequested.current = false;
      // The server decides the link (it keeps a stored one the save
      // did not name), so take it from the saved item. The designer
      // used to keep its own idea of the link until a reload, and
      // skipped the column sync for a link it did not know about.
      const link = savedFormLink(
        await res.json().catch(() => null),
        form,
      );
      if (
        link.linkedLayerId !== form.linkedLayerId ||
        link.linkedLayerKey !== form.linkedLayerKey
      ) {
        setForm((f) => withFormLink(f, link));
      }
      // Path-1 schema sync (#293 / #281d). Walk top-level and group
      // children for question types that map cleanly to typed
      // columns. Add missing columns to the linked layer's matching
      // sublayer. Additive: never rename or drop a column. An existing
      // column only widens (text to multi_select for list answers, new
      // codes in a choice list); see mergeQuestionFields.
      //
      // Failure here is non-fatal: the form save already succeeded
      // and the runtime keeps working via the JSONB properties path.
      // We surface the error in-line so the author knows the layer
      // didn't grow but doesn't have to rollback the form.
      if (link.linkedLayerId) {
        try {
          await syncPairedLayerColumns(
            link.linkedLayerId,
            link.linkedLayerKey ?? 'submissions',
            form.questions,
          );
          // Refresh the cached layer schema so the "matched / new
          // column" badges flip green without a page reload.
          const fresh = await fetchLayerSchema(
            link.linkedLayerId,
            link.linkedLayerKey,
          );
          setLayerSchema(fresh);
        } catch (err) {
          setError(
            t('formDesigner.errors.layerSyncFailed', {
              detail: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
      setSavedAt(new Date());
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t('formDesigner.errors.saveFailed'),
      );
    } finally {
      setSaving(false);
    }
  }

  function exportForm() {
    const env = toExportEnvelope(form);
    const blob = new Blob([JSON.stringify(env, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = suggestExportFilename(form);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function importFormFile(file: File) {
    setError(null);
    // #103: route .xlsx (and .xls / .xlsm) files through the
    // XLSForm/Survey123 importer instead of the JSON envelope parser.
    // Detected by extension because Survey123 templates and other
    // XLSForm authoring tools always emit one of these.  The xlsx
    // package is already a portal-web dep so the dynamic import
    // adds no install footprint, just a separate chunk so the
    // ~600KB SheetJS bundle isn't shipped to every form designer
    // session.
    const lower = file.name.toLowerCase();
    const isXlsx =
      lower.endsWith('.xlsx') ||
      lower.endsWith('.xls') ||
      lower.endsWith('.xlsm');
    if (isXlsx) {
      await importXlsFormFile(file);
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await file.text());
    } catch {
      setError(t('formDesigner.errors.invalidJson'));
      return;
    }
    const result = parseExportEnvelope(raw);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    // Confirm before clobbering existing work.
    const hasContent = form.questions.length > 0;
    if (hasContent) {
      const ok = await confirmDialog({
        title: t('formDesigner.confirm.replaceTitle'),
        message: t('formDesigner.confirm.replaceJsonMessage', {
          title: result.form.title,
          count: form.questions.length,
        }),
        confirmLabel: t('formDesigner.confirm.replaceLabel'),
        variant: 'danger',
      });
      if (!ok) return;
    }
    // An import replaces the questions, not the form's link to its
    // layer. The server keeps the stored link anyway, so dropping it
    // here only hid it from the designer and skipped the column sync.
    // Notifications and the response view stay this form's too.
    setForm((f) =>
      withFormSettings(withFormLink(fromImportEnvelope(result, itemId), f), f),
    );
    setSelectedId(null);
  }

  /**
   * #103: XLSForm / Survey123 import path.  Parses the workbook
   * client-side with SheetJS, hands the row arrays to the pure
   * translator in @gratis-gis/form-schema, and replaces the
   * current form with the result (after a confirm if there are
   * existing questions).  Warnings from the translator surface in
   * a follow-up dialog so the author knows which expressions /
   * unsupported types need a manual pass.
   */
  async function importXlsFormFile(file: File) {
    let workbook: XlsFormWorkbook;
    try {
      // Dynamic import keeps the vendored OOXML reader out of
      // the initial designer chunk -- only authors who actually
      // import an XLSForm pay for it (#51).
      const { readXlsx } = await import('@/lib/xlsx');
      const buf = await file.arrayBuffer();
      const wb = await readXlsx(buf);
      const sheetTo = (name: string): Record<string, unknown>[] => {
        if (!wb.sheetNames.includes(name)) return [];
        // Blank cells come through as empty strings already (the
        // reader pads short rows on the way out), which keeps the
        // translator's optional-field handling simple.
        return wb.sheetToObjects(name);
      };
      workbook = {
        survey: sheetTo('survey'),
        choices: sheetTo('choices'),
        settings: sheetTo('settings'),
        external_choices: sheetTo('external_choices'),
      };
      if (workbook.survey.length === 0) {
        setError(t('formDesigner.errors.xlsformEmpty'));
        return;
      }
    } catch (err) {
      setError(
        t('formDesigner.errors.xlsformReadFailed', {
          detail: err instanceof Error ? err.message : String(err),
        }),
      );
      return;
    }
    let imported: ReturnType<typeof importXlsForm>;
    try {
      imported = importXlsForm(workbook, { itemId });
    } catch (err) {
      setError(
        t('formDesigner.errors.xlsformReadFailed', {
          detail: err instanceof Error ? err.message : String(err),
        }),
      );
      return;
    }
    const { schema } = imported;
    // Required and visibility notes first: they change who can submit.
    const rank = (w: string): number => (/Required was turned off|relevant /.test(w) ? 0 : 1);
    const warnings = [...imported.warnings].sort((a, b) => rank(a) - rank(b));
    const hasContent = form.questions.length > 0;
    if (hasContent) {
      const ok = await confirmDialog({
        title: t('formDesigner.confirm.replaceTitle'),
        message: t('formDesigner.confirm.replaceXlsMessage', {
          title: schema.title,
          importCount: schema.questions.length,
        }),
        confirmLabel: t('formDesigner.confirm.replaceLabel'),
        variant: 'danger',
      });
      if (!ok) return;
    }
    setForm((f) => withFormSettings(withFormLink(schema, f), f));
    setSelectedId(null);
    if (warnings.length > 0) {
      // Stuff warnings in the error state so the existing banner
      // surfaces them.  We prefix "Imported with warnings" so the
      // user can tell it's not a failure.
      setError(
        t('formDesigner.errors.importedWithWarnings', {
          count: warnings.length,
          list:
            warnings.join('\n'),
        }),
      );
    }
  }

  function applyImported(
    qs: Question[],
    layer: { id: string; title: string; layerKey?: string },
  ) {
    unlinkRequested.current = false;
    setForm((f) => ({
      ...f,
      // Generated ids are column names, which repeat across a layer
      // and its related tables; ids must be unique in the form.
      questions: [...f.questions, ...uniquifyQuestionIds(f, qs)],
      linkedLayerId: layer.id,
      ...(layer.layerKey !== undefined ? { linkedLayerKey: layer.layerKey } : {}),
      meta: { ...(f.meta ?? {}), linkedLayerTitle: layer.title },
    }));
    setImportOpen(false);
  }

  function unlinkLayer() {
    unlinkRequested.current = true;
    setForm((f) => {
      const next: FormSchema = { ...f };
      delete next.linkedLayerId;
      delete next.linkedLayerKey;
      // Drop bindTo from each question -- the user's choice to
      // unlink means the form is no longer authoritative against any
      // layer schema. Question content stays.
      next.questions = stripBindings(next.questions);
      const meta = { ...(next.meta ?? {}) } as Record<string, unknown>;
      delete meta.linkedLayerTitle;
      next.meta = meta;
      return next;
    });
  }

  // #18 -- toolbar lives in BuilderShell's toolbarRight.  Title
  // input + design/preview tab toggle + Export / Import / Save
  // all go here.  Schema version chip moves alongside the title.
  const toolbarRight = (
    <div className="flex items-center gap-2">
      <input
        type="text"
        value={form.title}
        disabled={!canEdit}
        onChange={(e) => setForm({ ...form, title: e.target.value })}
        placeholder={t('formDesigner.shell.untitledPlaceholder')}
        className="rounded-md border border-border bg-surface-1 px-2 py-1 text-sm font-medium text-ink-0 focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60"
      />
      <span className="text-2xs uppercase tracking-wide text-muted">
        v{CURRENT_FORM_SCHEMA_VERSION}
      </span>
      <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5 text-xs">
        <button
          type="button"
          onClick={() => setTab('design')}
          className={`px-2 py-1 ${
            tab === 'design'
              ? 'rounded bg-surface-1 text-ink-0 shadow-xs'
              : 'text-muted'
          }`}
        >
          {t('formDesigner.shell.tabDesign')}
        </button>
        <button
          type="button"
          onClick={() => setTab('preview')}
          className={`px-2 py-1 ${
            tab === 'preview'
              ? 'rounded bg-surface-1 text-ink-0 shadow-xs'
              : 'text-muted'
          }`}
        >
          <Eye className="mr-1 inline h-3 w-3" />
          {t('formDesigner.shell.tabPreview')}
        </button>
        {/* #91: third tab for the per-form Responses viewer. Authors
            configure the responseView block here (reference map,
            read-side toolbar, lookback default, hide-submitter) and
            jump straight to /items/<id>/responses to see the live
            view. Folds the legacy Survey app type onto the form. */}
        <button
          type="button"
          onClick={() => setTab('responses')}
          className={`px-2 py-1 ${
            tab === 'responses'
              ? 'rounded bg-surface-1 text-ink-0 shadow-xs'
              : 'text-muted'
          }`}
        >
          <Inbox className="mr-1 inline h-3 w-3" />
          {t('formDesigner.shell.tabResponses')}
        </button>
      </div>
      <button
        type="button"
        onClick={exportForm}
        title={t('formDesigner.shell.exportTitle')}
        className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2"
      >
        <Download className="h-3.5 w-3.5" />
        {t('formDesigner.shell.export')}
      </button>
      {canEdit ? (
        <>
          <button
            type="button"
            // Bound to the XLSForm-import help doc (#118).  Pick-a-
            // control in the help drawer opens "Importing an XLSForm"
            // when the user picks this button.
            data-help="form-import-button"
            onClick={() => fileInputRef.current?.click()}
            title={t('formDesigner.shell.importTitle')}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2"
          >
            <Upload className="h-3.5 w-3.5" />
            {t('formDesigner.shell.import')}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            // Accept both the native JSON envelope and XLSForm
            // workbooks (Survey123, KoboToolbox, ODK, etc.).  We
            // route by extension inside importFormFile -- having
            // the picker offer both gives the author one button
            // to discover instead of "Import" vs "Import XLSForm".
            accept="application/json,.json,.xlsx,.xls,.xlsm,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void importFormFile(f);
              e.target.value = '';
            }}
          />
        </>
      ) : null}
      {canEdit ? (
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving}
          className="inline-flex h-8 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
        >
          {saving ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {t('common.save')}
        </button>
      ) : null}
    </div>
  );

  // Left rail = question-type palette.  Click a type to append to
  // the active page / group.
  const palettePanel = (
    <Palette canEdit={canEdit} onAdd={(t) => addQuestion(t, null)} />
  );

  // Right rail = the active question's properties + form-level
  // settings.  Properties already renders this distinction
  // internally based on whether `question` is set.
  //
  // #91: when the Responses tab is active the rail swaps in a
  // ResponseViewSettings panel instead -- the responseView block on
  // the form schema (reference map, read-side toolbar, lookback,
  // hide-submitter) has its own edit surface that doesn't intersect
  // with question-level properties.
  const propertiesPanel =
    tab === 'responses' ? (
      <ResponseViewSettings
        form={form}
        canEdit={canEdit}
        onUpdateForm={(patch) => setForm({ ...form, ...patch })}
      />
    ) : (
      <Properties
        form={form}
        question={selected}
        canEdit={canEdit}
        layerSchema={layerSchema}
        onUnlinkLayer={unlinkLayer}
        onChange={(patch) => {
          if (selected) updateQuestion(selected.id, patch);
        }}
        onRename={(newId) => {
          if (!selected) return;
          if (newId === selected.id) return;
          const ids = collectIds(form);
          ids.delete(selected.id);
          if (ids.has(newId)) {
            setError(
              t('formDesigner.errors.questionIdUsed', { id: newId }),
            );
            return;
          }
          setError(null);
          // Rewrite references in other questions' conditions and
          // calculations too, or they keep the old id and stop working.
          setForm((f) => renameQuestionInForm(f, selected.id, newId));
          setSelectedId(newId);
        }}
        onUpdateForm={(patch) => setForm({ ...form, ...patch })}
        onOpenImport={() => setImportOpen(true)}
      />
    );

  return (
    <>
      <BuilderShell
        storageKey="builder-shell:form"
        backHref="/items"
        title={t('formDesigner.shell.title')}
        icon={<FileText className="h-4 w-4 text-orange-600 dark:text-orange-400" />}
        toolbarRight={toolbarRight}
        leftPanel={palettePanel}
        leftPanelTitle={t('formDesigner.shell.leftPanelTitle')}
        leftRailIcon={<LayoutGrid className="h-4 w-4" />}
        rightPanel={propertiesPanel}
        rightPanelTitle={
          tab === 'responses'
            ? t('formDesigner.shell.rightPanelResponses')
            : t('formDesigner.shell.rightPanelProperties')
        }
        rightRailIcon={<SettingsIcon className="h-4 w-4" />}
      >
        <div className="absolute inset-0 flex flex-col overflow-hidden">
          {error ? (
            <p className="shrink-0 border-b border-danger/40 bg-danger/5 px-4 py-2 text-xs text-danger">
              {error}
            </p>
          ) : null}
          {savedAt && !error ? (
            <p className="shrink-0 border-b border-success/40 bg-success/10 px-4 py-1 text-2xs text-success">
              {t('formDesigner.shell.savedAt', {
                date: fmt.dateTime(savedAt),
              })}
            </p>
          ) : null}
          {tab === 'design' && canEdit ? (
            <LogicReviewPanel form={form} onChange={setForm} onSelect={setSelectedId} />
          ) : null}
          <div className="flex-1 overflow-auto">
            {tab === 'design' ? (
              <Canvas
                form={form}
                selectedId={selectedId}
                canEdit={canEdit}
                layerSchema={layerSchema}
                isLinked={Boolean(form.linkedLayerId)}
                onSelect={setSelectedId}
                onRemove={removeQuestion}
                onAddInto={addQuestion}
                onShareRow={shareRowWith}
                onMove={moveQuestion}
                onOpenImport={() => setImportOpen(true)}
              />
            ) : tab === 'preview' ? (
              <div className="bg-surface-0">
                {/* Preview is interactive: the author should be able
                    to click radios, fill in fields, add repeat
                    instances, hit the page-break Next button, and
                    see conditional logic fire.  onSubmit is a no-op
                    so dummy data never lands anywhere. */}
                <FormRuntime
                  form={form}
                  onSubmit={async () => {
                    /* preview discards submission */
                  }}
                />
              </div>
            ) : (
              <ResponsesIntro
                itemId={itemId}
                linkedLayerId={form.linkedLayerId ?? null}
              />
            )}
          </div>
        </div>
      </BuilderShell>

      {importOpen ? (
        <LayerImportDialog
          onClose={() => setImportOpen(false)}
          onApply={applyImported}
        />
      ) : null}
    </>
  );
}

// ---- Responses tab -----------------------------------------------

/**
 * #91: Responses tab landing card.  The tab itself is a configurator
 * for the form's responseView block; the canvas content here orients
 * the author and gives a one-click jump to the live Responses page.
 *
 * The right rail (ResponseViewSettings) is where the actual edits
 * happen; keeping the canvas content lightweight avoids cluttering
 * the surface with controls that are already a few pixels away.
 */
function ResponsesIntro({
  itemId,
  linkedLayerId,
}: {
  itemId: string;
  linkedLayerId: string | null;
}) {
  const t = useT();
  return (
    <div className="flex h-full items-start justify-center overflow-auto bg-surface-0 p-8">
      <div className="w-full max-w-2xl">
      <div className="rounded-lg border border-dashed border-border bg-surface-1 p-8 text-center shadow-card">
        <Inbox className="mx-auto h-8 w-8 text-orange-300" />
        <h2 className="mt-2 text-sm font-semibold text-ink-0">
          {t('formDesigner.responsesTab.heading')}
        </h2>
        <p className="mx-auto mt-1 max-w-md text-xs text-muted">
          {t('formDesigner.responsesTab.body')}
        </p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <a
            href={`/items/${itemId}/responses`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground hover:opacity-90"
          >
            <Play className="h-3.5 w-3.5" />
            {t('formDesigner.responsesTab.openViewer')}
          </a>
          {linkedLayerId ? (
            <a
              href={`/items/${linkedLayerId}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-0 px-3 py-1.5 text-sm font-medium text-ink-1 hover:bg-surface-2"
            >
              <Database className="h-3.5 w-3.5" />
              {t('formDesigner.responsesTab.openLayer')}
              <ExternalLink className="h-3 w-3 text-muted" />
            </a>
          ) : null}
        </div>
        {!linkedLayerId ? (
          <p className="mx-auto mt-4 max-w-md rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-2xs text-warn">
            {t('formDesigner.responsesTab.noLayerWarning')}
          </p>
        ) : null}
      </div>
      <div className="mt-4 text-left">
        <SubmissionReceipts formId={itemId} />
      </div>
      </div>
    </div>
  );
}

/** Tool keys exposed in the Responses-tab toolbar editor.  Mirrors
 *  the tool subset the legacy Survey app type used. */
type ResponseTool =
  | 'select'
  | 'query'
  | 'measure'
  | 'attribute-table'
  | 'legend'
  | 'print';

/** The tools the Responses page can actually switch: select, measure
 *  and print go to the runtime, and attribute-table decides whether
 *  the table opens on load. `query` and `legend` are not offered,
 *  because the runtime has no query control and always shows the
 *  legend, so the checkboxes changed nothing. Saved values are kept. */
const ALL_RESPONSE_TOOL_KEYS: ResponseTool[] = [
  'select',
  'measure',
  'attribute-table',
  'print',
];

function responseToolLabel(
  t: ReturnType<typeof useT>,
  key: ResponseTool,
): { label: string; hint: string } {
  const map: Record<ResponseTool, { label: string; hint: string }> = {
    select: {
      label: t('formDesigner.responseSettings.tools.select'),
      hint: t('formDesigner.responseSettings.tools.selectHint'),
    },
    query: {
      label: t('formDesigner.responseSettings.tools.query'),
      hint: t('formDesigner.responseSettings.tools.queryHint'),
    },
    measure: {
      label: t('formDesigner.responseSettings.tools.measure'),
      hint: t('formDesigner.responseSettings.tools.measureHint'),
    },
    'attribute-table': {
      label: t('formDesigner.responseSettings.tools.attributeTable'),
      hint: t('formDesigner.responseSettings.tools.attributeTableHint'),
    },
    legend: {
      label: t('formDesigner.responseSettings.tools.legend'),
      hint: t('formDesigner.responseSettings.tools.legendHint'),
    },
    print: {
      label: t('formDesigner.responseSettings.tools.print'),
      hint: t('formDesigner.responseSettings.tools.printHint'),
    },
  };
  return map[key];
}

/** Default toolbar when the author hasn't picked one yet.  Mirrors
 *  the runtime fallback in apps/portal-web/src/app/items/[id]/responses/page.tsx
 *  so authors see exactly what visitors will see by default. */
const DEFAULT_RESPONSE_TOOLS: ResponseTool[] = [
  'select',
  'measure',
  'attribute-table',
  'legend',
];

/**
 * Right-rail panel for the Responses tab.  Edits form.responseView
 * in place; save lands the whole form schema including the block.
 */
function ResponseViewSettings({
  form,
  canEdit,
  onUpdateForm,
}: {
  form: FormSchema;
  canEdit: boolean;
  onUpdateForm: (patch: Partial<FormSchema>) => void;
}) {
  const t = useT();
  const rv = form.responseView ?? {};
  const tools: ResponseTool[] = Array.isArray(rv.tools)
    ? (rv.tools as ResponseTool[])
    : DEFAULT_RESPONSE_TOOLS;
  const mapId = typeof rv.mapId === 'string' && rv.mapId ? rv.mapId : null;
  const [mapTitle, setMapTitle] = useState<string | null>(null);
  const [pickingMap, setPickingMap] = useState(false);

  // Resolve the picked map's title for the chip.  Same lightweight
  // GET as survey/detail.tsx; absence is silent (the runtime falls
  // back to the paired layer's extent anyway).
  useEffect(() => {
    if (!mapId) {
      setMapTitle(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/portal/items/${mapId}`);
        if (cancelled) return;
        if (!res.ok) return;
        const item = (await res.json()) as { title: string };
        setMapTitle(item.title);
      } catch {
        /* silent */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mapId]);

  /**
   * Accepts patches whose values may be `undefined` (callers use that
   * to signal "remove this key"); the cleanup step below strips those
   * before we hand the result back to onUpdateForm so the persisted
   * shape stays compatible with `exactOptionalPropertyTypes: true`.
   */
  function patchResponseView(
    next: {
      mapId?: string | undefined;
      tools?: ResponseTool[] | undefined;
      defaultLookbackDays?: number | undefined;
      hideSubmitter?: boolean | undefined;
    },
  ) {
    // Start from current rv, then apply next on top so callers can
    // either set a key (string/number/...) OR remove it (undefined).
    const merged: {
      mapId?: string | undefined;
      tools?: ResponseTool[] | undefined;
      defaultLookbackDays?: number | undefined;
      hideSubmitter?: boolean | undefined;
    } = { ...rv, ...next };
    const cleaned: NonNullable<FormSchema['responseView']> = {};
    if (merged.mapId !== undefined) cleaned.mapId = merged.mapId;
    if (merged.tools !== undefined) cleaned.tools = merged.tools;
    if (merged.defaultLookbackDays !== undefined)
      cleaned.defaultLookbackDays = merged.defaultLookbackDays;
    if (merged.hideSubmitter !== undefined)
      cleaned.hideSubmitter = merged.hideSubmitter;
    onUpdateForm({ responseView: cleaned });
  }

  function toggleTool(key: ResponseTool, on: boolean) {
    const next = on
      ? [...tools.filter((t) => t !== key), key]
      : tools.filter((t) => t !== key);
    patchResponseView({ tools: next });
  }

  return (
    <aside className="border-l border-border bg-surface-2/40 p-3 lg:sticky lg:top-0 lg:max-h-screen lg:overflow-y-auto">
      <section className="mb-4">
        <h3 className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted">
          <MapIcon className="h-3.5 w-3.5" />
          {t('formDesigner.responseSettings.referenceMap')}
        </h3>
        <p className="text-2xs text-muted">
          {t('formDesigner.responseSettings.referenceMapHint')}
        </p>
        {mapId ? (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-border bg-surface-0 px-2 py-1.5">
            <span className="truncate text-xs font-medium text-ink-0">
              {mapTitle ?? mapId.slice(0, 8)}
            </span>
            {canEdit ? (
              <button
                type="button"
                onClick={() => patchResponseView({ mapId: undefined })}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted hover:bg-surface-2 hover:text-danger"
                aria-label={t(
                  'formDesigner.responseSettings.clearReferenceMapAria',
                )}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        ) : (
          <p className="mt-2 rounded-md border border-dashed border-border px-2 py-2 text-2xs text-muted">
            {t('formDesigner.responseSettings.noReferenceMap')}
          </p>
        )}
        {canEdit ? (
          <button
            type="button"
            onClick={() => setPickingMap(true)}
            className="mt-2 rounded-md border border-border bg-surface-0 px-2 py-1 text-xs font-medium hover:bg-surface-2"
          >
            {mapId
              ? t('formDesigner.responseSettings.changeMap')
              : t('formDesigner.responseSettings.pickMap')}
          </button>
        ) : null}
      </section>

      <section className="mb-4">
        <h3 className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted">
          <Wrench className="h-3.5 w-3.5" />
          {t('formDesigner.responseSettings.toolbar')}
        </h3>
        <p className="text-2xs text-muted">
          {t('formDesigner.responseSettings.toolbarHint')}
        </p>
        <div className="mt-2 grid grid-cols-1 gap-2">
          {ALL_RESPONSE_TOOL_KEYS.map((key) => {
            const { label, hint } = responseToolLabel(t, key);
            const on = tools.includes(key);
            return (
              <label
                key={key}
                className="flex items-start gap-2 text-xs"
                title={hint}
              >
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!canEdit}
                  onChange={(e) => toggleTool(key, e.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5 cursor-pointer"
                />
                <span>
                  <span className="font-medium text-ink-1">{label}</span>
                  <span className="block text-2xs text-muted">{hint}</span>
                </span>
              </label>
            );
          })}
        </div>
      </section>

      <section>
        <h3 className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted">
          <Clock className="h-3.5 w-3.5" />
          {t('formDesigner.responseSettings.responseOptions')}
        </h3>
        <div className="space-y-3 text-xs">
          <label className="flex items-center justify-between gap-2">
            <span className="flex-1">
              <span className="block font-medium text-ink-1">
                {t('formDesigner.responseSettings.defaultLookback')}
              </span>
              <span className="block text-2xs text-muted">
                {t('formDesigner.responseSettings.defaultLookbackHint')}
              </span>
            </span>
            {/* Disabled until the Responses page reads these two
                settings. Nothing reads them yet, and "Hide submitter"
                reads as a privacy control while the submitter is
                still shown. */}
            <input
              type="number"
              min={0}
              step={1}
              disabled
              value={rv.defaultLookbackDays ?? ''}
              onChange={(e) => {
                const v = e.target.value;
                if (v === '') {
                  patchResponseView({ defaultLookbackDays: undefined });
                } else {
                  const parsed = parseInt(v, 10);
                  patchResponseView({
                    defaultLookbackDays: Number.isFinite(parsed)
                      ? Math.max(0, parsed)
                      : 0,
                  });
                }
              }}
              className="h-7 w-20 rounded-md border border-border bg-surface-0 px-2 text-xs focus:border-accent focus:outline-hidden"
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            <span className="inline-flex flex-1 items-center gap-1.5">
              <UserCircle className="h-3 w-3 text-muted" />
              <span className="flex-1">
                <span className="block font-medium text-ink-1">
                  {t('formDesigner.responseSettings.hideSubmitter')}
                </span>
                <span className="block text-2xs text-muted">
                  {t('formDesigner.responseSettings.hideSubmitterHint')}
                </span>
              </span>
            </span>
            <input
              type="checkbox"
              disabled
              checked={rv.hideSubmitter ?? false}
              onChange={(e) => {
                patchResponseView({
                  hideSubmitter: e.target.checked ? true : undefined,
                });
              }}
              className="h-3.5 w-3.5 cursor-pointer"
            />
          </label>
        </div>
        <p className="mt-2 rounded-md border border-border bg-surface-1 px-2 py-1.5 text-2xs text-muted">
          {t('formDesigner.responseSettings.persistNote')}
        </p>
      </section>

      <PickMapDialog
        open={pickingMap}
        onClose={() => setPickingMap(false)}
        onPick={(m) => {
          patchResponseView({ mapId: m.id });
          setPickingMap(false);
        }}
      />
    </aside>
  );
}

// ---- Palette ----------------------------------------------------

type PaletteGroup =
  | 'text'
  | 'numeric'
  | 'choice'
  | 'matrix'
  | 'scale'
  | 'time'
  | 'identity'
  | 'media'
  | 'spatial'
  | 'logic'
  | 'layout';

interface PaletteEntry {
  type: QuestionType;
  icon: typeof Type;
  group: PaletteGroup;
}

/** Display order + label for each palette group. Layout sits at the
 *  top because authors typically scaffold a form (page breaks,
 *  groups, dividers, notes) before they add the actual questions.
 *  Logic and Geometry land at the bottom because they're either
 *  advanced (calculated, hidden, acknowledge) or specialized. */
const PALETTE_GROUP_IDS: PaletteGroup[] = [
  'layout',
  'text',
  'numeric',
  'choice',
  'matrix',
  'scale',
  'time',
  'identity',
  'media',
  'spatial',
  'logic',
];

const PALETTE: PaletteEntry[] = [
  { type: 'text', icon: Type, group: 'text' },
  { type: 'multiline', icon: AlignLeft, group: 'text' },
  { type: 'email', icon: Mail, group: 'text' },
  { type: 'url', icon: Link, group: 'text' },
  { type: 'phone', icon: Phone, group: 'text' },
  { type: 'regex', icon: Regex, group: 'text' },
  { type: 'number', icon: Hash, group: 'numeric' },
  { type: 'integer', icon: Hash, group: 'numeric' },
  { type: 'boolean', icon: ToggleLeft, group: 'choice' },
  { type: 'select-one', icon: Circle, group: 'choice' },
  { type: 'select-many', icon: CheckSquare, group: 'choice' },
  { type: 'matrix-single', icon: Grid3x3, group: 'matrix' },
  { type: 'matrix-multi', icon: Grid3x3, group: 'matrix' },
  { type: 'matrix-dropdown', icon: Grid3x3, group: 'matrix' },
  { type: 'matrix-rating', icon: Grid3x3, group: 'matrix' },
  { type: 'ranking', icon: ListOrdered, group: 'choice' },
  { type: 'rating', icon: Star, group: 'scale' },
  { type: 'likert', icon: Sliders, group: 'scale' },
  { type: 'nps', icon: BarChart3, group: 'scale' },
  { type: 'slider', icon: Sliders, group: 'scale' },
  { type: 'date', icon: Calendar, group: 'time' },
  { type: 'time', icon: Clock, group: 'time' },
  { type: 'datetime', icon: CalendarClock, group: 'time' },
  { type: 'name', icon: User, group: 'identity' },
  { type: 'address', icon: Home, group: 'identity' },
  { type: 'photo', icon: Camera, group: 'media' },
  { type: 'audio', icon: Mic, group: 'media' },
  { type: 'video', icon: Video, group: 'media' },
  { type: 'barcode', icon: ScanLine, group: 'media' },
  { type: 'sketch', icon: Pencil, group: 'media' },
  { type: 'file', icon: FileText, group: 'media' },
  { type: 'image-choice', icon: Image, group: 'media' },
  { type: 'image-display', icon: Image, group: 'media' },
  { type: 'image-hotspot', icon: Crosshair, group: 'media' },
  { type: 'signature', icon: Type, group: 'media' },
  { type: 'geopoint', icon: MapPin, group: 'spatial' },
  { type: 'geotrace', icon: SplitSquareHorizontal, group: 'spatial' },
  { type: 'geoshape', icon: Square, group: 'spatial' },
  { type: 'pick-feature', icon: Crosshair, group: 'spatial' },
  { type: 'route', icon: SplitSquareHorizontal, group: 'spatial' },
  { type: 'area-buffer', icon: Circle, group: 'spatial' },
  { type: 'calculated', icon: Calculator, group: 'logic' },
  { type: 'note', icon: TextIcon, group: 'layout' },
  { type: 'divider', icon: Minus, group: 'layout' },
  { type: 'acknowledge', icon: ShieldCheck, group: 'logic' },
  { type: 'hidden', icon: EyeOff, group: 'logic' },
  { type: 'page', icon: Workflow, group: 'layout' },
  { type: 'group', icon: ListChecks, group: 'layout' },
];

function paletteTypeLabel(t: ReturnType<typeof useT>, type: QuestionType): string {
  return t(`formDesigner.palette.types.${type}`);
}

function paletteGroupLabel(t: ReturnType<typeof useT>, id: PaletteGroup): string {
  return t(`formDesigner.palette.groups.${id}`);
}

function Palette({
  canEdit,
  onAdd,
}: {
  canEdit: boolean;
  onAdd: (type: QuestionType) => void;
}) {
  const t = useT();
  // Search query filters the palette by label or type. When non-empty
  // we auto-expand every group so matches don't hide behind a closed
  // header.
  const [query, setQuery] = useState('');
  // Per-group collapsed state. Default: all open. We keep the state
  // keyed by group id so a new group added later doesn't accidentally
  // start collapsed.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // Bucket entries by group, preserving the QUESTION_TYPES order
  // within each bucket so any new schema type slots in cleanly.
  const buckets = new Map<PaletteGroup, PaletteEntry[]>();
  for (const t of QUESTION_TYPES) {
    const entry = PALETTE.find((e) => e.type === t);
    if (!entry) continue;
    const list = buckets.get(entry.group) ?? [];
    list.push(entry);
    buckets.set(entry.group, list);
  }

  const trimmed = query.trim().toLowerCase();
  const isSearching = trimmed.length > 0;

  function matches(entry: PaletteEntry): boolean {
    if (!isSearching) return true;
    const label = paletteTypeLabel(t, entry.type).toLowerCase();
    return (
      label.includes(trimmed) || entry.type.toLowerCase().includes(trimmed)
    );
  }

  function toggleGroup(id: string) {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  return (
    <aside className="border-b border-border bg-surface-2/40 p-3 lg:sticky lg:top-0 lg:max-h-screen lg:overflow-y-auto lg:border-b-0 lg:border-r">
      <p className="mb-2 text-2xs font-medium uppercase tracking-wide text-muted">
        {t('formDesigner.palette.heading')}
      </p>
      <div className="relative mb-3">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('formDesigner.palette.searchPlaceholder')}
          className="block h-8 w-full rounded-md border border-border bg-surface-1 pl-7 pr-7 text-xs text-ink-1 placeholder:text-muted focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
        />
        {query ? (
          <button
            type="button"
            onClick={() => setQuery('')}
            aria-label={t('formDesigner.palette.clearSearchAria')}
            className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-muted hover:bg-surface-2"
          >
            <X className="h-3 w-3" />
          </button>
        ) : null}
      </div>
      <div className="space-y-2">
        {PALETTE_GROUP_IDS.map((groupId) => {
          const entries = buckets.get(groupId);
          if (!entries || entries.length === 0) return null;
          const visible = entries.filter(matches);
          // Hide a group entirely when searching and nothing matches.
          if (isSearching && visible.length === 0) return null;
          // While searching, force-open so matches are reachable.
          const isOpen = isSearching ? true : !collapsed[groupId];
          return (
            <div key={groupId}>
              <button
                type="button"
                onClick={() => toggleGroup(groupId)}
                disabled={isSearching}
                className="flex w-full items-center gap-1 px-0.5 py-0.5 text-2xs font-medium uppercase tracking-wide text-muted hover:text-ink-1 disabled:cursor-default disabled:opacity-90"
              >
                {isOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                <span>{paletteGroupLabel(t, groupId)}</span>
                <span className="ml-auto text-2xs tabular-nums text-muted/60">
                  {isSearching ? `${visible.length}` : entries.length}
                </span>
              </button>
              {isOpen ? (
                <div className="mt-1 flex flex-wrap gap-1.5 lg:flex-col">
                  {visible.map((entry) => {
                    const Icon = entry.icon;
                    // A type no runtime can capture is shown, greyed,
                    // rather than hidden: the schema supports it, an
                    // imported XLSForm can contain one, and an author
                    // deserves to know it is coming. What it must not
                    // be is draggable, because dropping one in used to
                    // produce a question a respondent could look at
                    // and never answer.
                    const unavailable = isUncapturable(entry.type);
                    return (
                      <button
                        type="button"
                        key={entry.type}
                        draggable={canEdit && !unavailable}
                        onDragStart={(e) => {
                          e.dataTransfer.setData('text/x-question-type', entry.type);
                          e.dataTransfer.effectAllowed = 'copy';
                        }}
                        onClick={() => canEdit && !unavailable && onAdd(entry.type)}
                        disabled={!canEdit || unavailable}
                        title={
                          unavailable
                            ? t('formDesigner.palette.unavailableTitle')
                            : undefined
                        }
                        className="inline-flex w-full items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2 py-1.5 text-xs text-ink-1 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Icon className="h-3.5 w-3.5 text-muted" />
                        <span className="truncate text-left">
                          {paletteTypeLabel(t, entry.type)}
                        </span>
                        {unavailable ? (
                          <span className="ml-auto shrink-0 rounded border border-border px-1 text-2xs text-muted">
                            {t('formDesigner.palette.soon')}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
        {isSearching &&
        Array.from(buckets.values()).flat().filter(matches).length === 0 ? (
          <p className="px-1 py-2 text-2xs text-muted">
            {t('formDesigner.palette.noMatch', { query })}
          </p>
        ) : null}
      </div>
    </aside>
  );
}

// ---- Canvas (recursive) -----------------------------------------

interface CanvasCallbacks {
  selectedId: QuestionId | null;
  canEdit: boolean;
  layerSchema: LayerSchema | null;
  isLinked: boolean;
  onSelect: (id: QuestionId) => void;
  onRemove: (id: QuestionId) => void;
  onAddInto: (
    type: QuestionType,
    containerId: QuestionId | null,
    index?: number,
  ) => void;
  onShareRow: (
    targetId: QuestionId,
    src:
      | { kind: 'new'; type: QuestionType }
      | { kind: 'existing'; id: QuestionId },
  ) => void;
  onMove: (
    sourceId: QuestionId,
    target: { containerId: QuestionId | null; index: number },
  ) => void;
}

function Canvas({
  form,
  onOpenImport,
  ...cb
}: { form: FormSchema; onOpenImport: () => void } & CanvasCallbacks) {
  // Last-resort drop target: anywhere in the canvas's whitespace.
  // Child drop slots stopPropagation so this only fires when the
  // user drops on empty area (e.g. below the last question, or in
  // the gutter after scrolling the palette to find a tile and the
  // form is short). Falls through to "append to top-level form".
  function onCanvasDrop(e: React.DragEvent<HTMLElement>) {
    if (!cb.canEdit) return;
    const newType = e.dataTransfer.getData('text/x-question-type');
    const sourceId = e.dataTransfer.getData('text/x-reorder-id');
    if (!newType && !sourceId) return;
    e.preventDefault();
    if (newType) {
      cb.onAddInto(newType as QuestionType, null);
    } else if (sourceId) {
      cb.onMove(sourceId, {
        containerId: null,
        index: form.questions.length,
      });
    }
  }
  return (
    <main
      className="min-h-[420px] border-b border-border bg-surface-0 p-4 lg:border-b-0"
      onDragOver={(e) => {
        if (!cb.canEdit) return;
        e.preventDefault();
      }}
      onDrop={onCanvasDrop}
    >
      {form.questions.length === 0 ? (
        <EmptyCanvas
          canEdit={cb.canEdit}
          onAddType={(t) => cb.onAddInto(t, null)}
          onMoveTop={(id) => cb.onMove(id, { containerId: null, index: 0 })}
          onOpenImport={onOpenImport}
        />
      ) : (
        <QuestionList list={form.questions} containerId={null} {...cb} />
      )}
    </main>
  );
}

function EmptyCanvas({
  canEdit,
  onAddType,
  onMoveTop,
  onOpenImport,
}: {
  canEdit: boolean;
  onAddType: (t: QuestionType) => void;
  onMoveTop: (id: QuestionId) => void;
  onOpenImport: () => void;
}) {
  const t = useT();
  return (
    <div
      className="flex h-64 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border bg-surface-1 text-center text-sm text-muted"
      onDragOver={(e) => {
        if (canEdit) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!canEdit) return;
        e.preventDefault();
        // CRITICAL: stopPropagation is what prevents the same drop
        // event from also firing on the parent <main>'s onDrop, which
        // would call cb.onAddInto a second time and add the question
        // twice. Without it, a single drop on a blank form produces
        // two questions with sequential ids ("note", "note_2").
        e.stopPropagation();
        const newType = e.dataTransfer.getData('text/x-question-type');
        const sourceId = e.dataTransfer.getData('text/x-reorder-id');
        if (newType) onAddType(newType as QuestionType);
        else if (sourceId) onMoveTop(sourceId);
      }}
    >
      <Plus className="h-5 w-5" />
      <span>{t('formDesigner.canvas.emptyHint')}</span>
      {canEdit ? (
        <button
          type="button"
          onClick={onOpenImport}
          className="mt-1 inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2"
        >
          <Database className="h-3.5 w-3.5" />
          {t('formDesigner.canvas.linkLayer')}
        </button>
      ) : null}
    </div>
  );
}

function QuestionList({
  list,
  containerId,
  ...cb
}: { list: Question[]; containerId: QuestionId | null } & CanvasCallbacks) {
  // Mirror the runtime's row-packing so the design view shows
  // questions side-by-side when the author has set narrower widths.
  // Each row becomes a flex container; insert-before drop slots go
  // ABOVE each row (and there's a trailing drop slot at the bottom).
  // We don't offer drop targets between cells in the same row to
  // keep the drag-drop story simple -- if you need to insert a
  // question between two side-by-side ones, drop at the row above
  // and reorder, or temporarily widen one to break the row.
  const rows = packIntoRows(list);
  // We need each question's absolute index in the flat `list` for
  // the drop targets, not its index within the row.
  const indexOf = new Map(list.map((q, i) => [q.id, i]));
  return (
    <ul className="space-y-2">
      {rows.map((row, ri) => {
        const firstId = row[0]!.id;
        const firstIdx = indexOf.get(firstId) ?? 0;
        return (
          <li key={`row-${ri}-${firstId}`}>
            <DropSlot
              containerId={containerId}
              index={firstIdx}
              canEdit={cb.canEdit}
              onAddType={(t) => cb.onAddInto(t, containerId, firstIdx)}
              onMove={(id) =>
                cb.onMove(id, { containerId, index: firstIdx })
              }
            />
            {row.length === 1 ? (
              <QuestionRow
                q={row[0]!}
                index={firstIdx}
                siblingCount={list.length}
                containerId={containerId}
                {...cb}
              />
            ) : (
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-stretch">
                {row.map((q) => {
                  const idx = indexOf.get(q.id) ?? 0;
                  return (
                    <div
                      key={q.id}
                      className={`min-w-0 ${widthToClass(q.layout?.width)}`}
                    >
                      <QuestionRow
                        q={q}
                        index={idx}
                        siblingCount={list.length}
                        containerId={containerId}
                        {...cb}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </li>
        );
      })}
      <li>
        <DropSlot
          containerId={containerId}
          index={list.length}
          canEdit={cb.canEdit}
          onAddType={(t) => cb.onAddInto(t, containerId, list.length)}
          onMove={(id) => cb.onMove(id, { containerId, index: list.length })}
        />
      </li>
    </ul>
  );
}

function DropSlot({
  containerId: _containerId,
  index: _index,
  canEdit,
  onAddType,
  onMove,
}: {
  containerId: QuestionId | null;
  index: number;
  canEdit: boolean;
  onAddType: (t: QuestionType) => void;
  onMove: (sourceId: QuestionId) => void;
}) {
  const [over, setOver] = useState(false);
  if (!canEdit) return null;
  return (
    <div
      className={`h-3 rounded transition ${
        over ? 'bg-accent/30' : 'bg-transparent'
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setOver(false);
        const newType = e.dataTransfer.getData('text/x-question-type');
        const sourceId = e.dataTransfer.getData('text/x-reorder-id');
        if (newType) onAddType(newType as QuestionType);
        else if (sourceId) onMove(sourceId);
      }}
    />
  );
}

function QuestionRow({
  q,
  index,
  siblingCount,
  containerId,
  selectedId,
  canEdit,
  layerSchema,
  isLinked,
  onSelect,
  onRemove,
  onAddInto,
  onShareRow,
  onMove,
}: {
  q: Question;
  index: number;
  siblingCount: number;
  containerId: QuestionId | null;
} & CanvasCallbacks) {
  const t = useT();
  const [overTop, setOverTop] = useState(false);
  const canMoveUp = index > 0;
  const canMoveDown = index < siblingCount - 1;

  // Drop onto a question card. For "real" questions (anything that
  // accepts a value), the gesture means "share a row with this one":
  // the target and its existing row-mates get rebalanced to equal
  // fractions and the source slots in next to the target. For
  // structural / display-only types (group, page, note, divider,
  // hidden, image-display) sharing a row makes no sense, so we
  // preserve the older insert-before behavior.
  const isStructural =
    q.type === 'group' ||
    q.type === 'page' ||
    q.type === 'note' ||
    q.type === 'divider' ||
    q.type === 'hidden' ||
    q.type === 'image-display';

  function onTopDrop(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setOverTop(false);
    const newType = e.dataTransfer.getData('text/x-question-type');
    const sourceId = e.dataTransfer.getData('text/x-reorder-id');
    if (isStructural) {
      // Drop onto a structural row -> insert immediately before it.
      if (newType) onAddInto(newType as QuestionType, containerId, index);
      else if (sourceId && sourceId !== q.id) {
        onMove(sourceId, { containerId, index });
      }
      return;
    }
    // Drop onto a real question -> share-row gesture.
    if (newType) {
      onShareRow(q.id, { kind: 'new', type: newType as QuestionType });
    } else if (sourceId && sourceId !== q.id) {
      onShareRow(q.id, { kind: 'existing', id: sourceId });
    }
  }

  return (
    <div
      className={`relative h-full rounded-md border ${
        q.id === selectedId
          ? 'border-accent ring-2 ring-accent/30'
          : 'border-border'
      } bg-surface-1 p-3 ${overTop ? 'border-accent' : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          onSelect(q.id);
        }}
        onDragOver={(e) => {
          if (!canEdit) return;
          e.preventDefault();
          e.stopPropagation();
          setOverTop(true);
        }}
        onDragLeave={() => setOverTop(false)}
        onDrop={onTopDrop}
      >
        <div className="flex items-start gap-2">
          {canEdit ? (
            <button
              type="button"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('text/x-reorder-id', q.id);
                e.dataTransfer.effectAllowed = 'move';
              }}
              className="cursor-grab text-muted hover:text-ink-0"
              aria-label={t('formDesigner.canvas.dragReorderAria')}
            >
              <GripVertical className="h-4 w-4" />
            </button>
          ) : null}
          <div className="flex-1">
            <p className="text-xs uppercase tracking-wide text-muted">
              {q.type} · <span className="font-mono">{q.id}</span>
              {q.type === 'group' && q.repeat ? (
                <span className="ml-1.5 inline-flex rounded-full bg-accent/10 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-accent">
                  {t('formDesigner.canvas.repeatBadge')}
                </span>
              ) : null}
              {q.type === 'group' && isAttachmentGroup(q, layerSchema) ? (
                <span
                  title={t('formDesigner.canvas.attachmentGroupTitle')}
                  className="ml-1.5 inline-flex rounded-full bg-success/15 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-success"
                >
                  {t('formDesigner.canvas.attachmentBadge')}
                </span>
              ) : null}
              <LinkStatusBadge status={questionLinkStatus(q, layerSchema, isLinked)} />
            </p>
            <p className="text-sm font-medium text-ink-0">{q.label}</p>
            {q.hint ? <p className="text-xs text-muted">{q.hint}</p> : null}
            {/* Inline preview of the question's input UI. Renders
                the same component the runtime would, wrapped in a
                pointer-events-none div so clicks still hit the
                row's selection handler. Authors see what their
                form looks like without flipping to Preview. */}
            {q.type !== 'group' && q.type !== 'page' && q.type !== 'hidden' ? (
              <div className="mt-2">
                <QuestionPreview q={q} />
              </div>
            ) : null}
          </div>
          {canEdit ? (
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                disabled={!canMoveUp}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!canMoveUp) return;
                  // Insert before the previous sibling.
                  onMove(q.id, { containerId, index: index - 1 });
                }}
                className="rounded p-1 text-muted hover:bg-surface-2 hover:text-ink-0 disabled:opacity-30"
                aria-label={t('formDesigner.canvas.moveUpAria')}
                title={t('formDesigner.canvas.moveUpTitle')}
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!canMoveDown}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!canMoveDown) return;
                  // moveInTree detaches first, then adjusts the
                  // insert index when the source sat before the
                  // target in the same container. Passing index+2
                  // lands the question one slot later (see
                  // moveInTree index math).
                  onMove(q.id, { containerId, index: index + 2 });
                }}
                className="rounded p-1 text-muted hover:bg-surface-2 hover:text-ink-0 disabled:opacity-30"
                aria-label={t('formDesigner.canvas.moveDownAria')}
                title={t('formDesigner.canvas.moveDownTitle')}
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(q.id);
                }}
                className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                aria-label={t('formDesigner.canvas.removeQuestionAria')}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}
        </div>

        {/* Group children rendered inside the row, so dropping on
            the group adds to its children, not to the parent. */}
      {q.type === 'group' ? (
        <div
          className="mt-3 rounded border border-dashed border-border bg-surface-2/30 p-2"
          onClick={(e) => e.stopPropagation()}
            onDragOver={(e) => {
              if (!canEdit) return;
              e.preventDefault();
              e.stopPropagation();
            }}
            onDrop={(e) => {
              if (!canEdit) return;
              e.preventDefault();
              e.stopPropagation();
              const newType = e.dataTransfer.getData('text/x-question-type');
              const sourceId = e.dataTransfer.getData('text/x-reorder-id');
              if (newType) onAddInto(newType as QuestionType, q.id);
              else if (sourceId && sourceId !== q.id) {
                onMove(sourceId, { containerId: q.id, index: q.children.length });
              }
            }}
          >
            {/* Hint inside attachment groups. Earlier copy promised
                authors that questions dropped here become per-attachment
                fields stored alongside the file. That was aspirational,
                not accurate: FeatureAttachment is a fixed schema and
                non-attachment questions inside this group don't persist
                anywhere on the file. (#158 / #173 design decision)
                The right pattern for per-photo metadata is a related
                event layer (one row per inspection / visit / observation,
                with photos attached to each event row). For now we
                warn authors instead of silently storing nothing. */}
            {isAttachmentGroup(q, layerSchema) ? (
              <p className="mb-2 rounded border border-success/30 bg-success/10 px-2 py-1 text-2xs text-success">
                <span className="font-semibold">
                  {t('formDesigner.canvas.attachmentMetadataWarningLead')}
                </span>{' '}
                {t('formDesigner.canvas.attachmentMetadataWarningBody')}
              </p>
            ) : null}
            {q.children.length === 0 ? (
              <p className="px-2 py-3 text-center text-2xs text-muted">
                {t('formDesigner.canvas.dropQuestionsHere')}
              </p>
            ) : (
              <QuestionList
                list={q.children}
                containerId={q.id}
                selectedId={selectedId}
                canEdit={canEdit}
                layerSchema={layerSchema}
                isLinked={isLinked}
                onSelect={onSelect}
                onRemove={onRemove}
                onAddInto={onAddInto}
                onShareRow={onShareRow}
                onMove={onMove}
              />
            )}
        </div>
      ) : null}
    </div>
  );
}

// ---- Properties -------------------------------------------------

/**
 * Locally-buffered text input for editing a question id (#324).
 *
 * Why local state: the question id doubles as the bound column name
 * in the layer schema, so committing every intermediate value as the
 * user types corrupts the schema mid-edit. Just as bad, the live
 * selection key is the question id, so a transiently-empty id (e.g.
 * the moment after the author select-all-deletes the field, before
 * typing a replacement) flips the panel into the empty state and
 * the author loses every other property they were editing.
 *
 * The component is mounted with a `key={question.id}` from the
 * caller, so a successful commit (or a switch to a different
 * question) remounts it and re-seeds the input from the canonical
 * value; we don't need a useEffect to sync.
 *
 * Commit triggers: blur, Enter. Escape reverts to the seeded value.
 * Empty / whitespace / unchanged values silently revert without
 * firing onCommit -- a question id of "" is never a sensible
 * intent and it's better UX to drop it on the floor than to surface
 * a nag.
 */
function BufferedIdInput({
  initial,
  disabled,
  inputClassName,
  onCommit,
}: {
  initial: string;
  disabled: boolean;
  inputClassName: string;
  onCommit: (newId: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <input
      type="text"
      value={value}
      disabled={disabled}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => {
        const trimmed = value.trim();
        if (!trimmed || trimmed === initial) {
          setValue(initial);
          return;
        }
        onCommit(trimmed);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          (e.target as HTMLInputElement).blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          setValue(initial);
          (e.target as HTMLInputElement).blur();
        }
      }}
      className={inputClassName}
    />
  );
}

function Properties({
  form,
  question,
  canEdit,
  layerSchema,
  onChange,
  onRename,
  onUpdateForm,
  onOpenImport,
  onUnlinkLayer,
}: {
  form: FormSchema;
  question: Question | null;
  canEdit: boolean;
  layerSchema: LayerSchema | null;
  onChange: (patch: Partial<Question>) => void;
  onRename: (newId: string) => void;
  onUpdateForm: (patch: Partial<FormSchema>) => void;
  onOpenImport: () => void;
  onUnlinkLayer: () => void;
}) {
  const t = useT();
  if (!question) {
    return (
      <aside className="border-l border-border bg-surface-2/40 p-3 lg:sticky lg:top-0 lg:max-h-screen lg:overflow-y-auto">
        <p className="mb-2 text-2xs font-medium uppercase tracking-wide text-muted">
          {t('formDesigner.properties.formHeading')}
        </p>
        <Field label={t('formDesigner.properties.description')}>
          <textarea
            rows={3}
            value={form.description ?? ''}
            disabled={!canEdit}
            onChange={(e) => onUpdateForm({ description: e.target.value })}
            className={inputCls}
          />
        </Field>
        {form.linkedLayerId ? (
          <LinkedLayerSummary
            form={form}
            layerSchema={layerSchema}
            canEdit={canEdit}
            onUnlinkLayer={onUnlinkLayer}
          />
        ) : canEdit ? (
          <button
            type="button"
            onClick={onOpenImport}
            className="mb-3 inline-flex h-8 w-full items-center justify-center gap-1 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2"
          >
            <Database className="h-3.5 w-3.5" />
            {t('formDesigner.properties.linkLayer')}
          </button>
        ) : null}
        <NotifySettings
          form={form}
          canEdit={canEdit}
          onUpdateForm={onUpdateForm}
        />
        <p className="mt-1 text-2xs text-muted">
          {t('formDesigner.properties.selectQuestion')}
        </p>
      </aside>
    );
  }
  return (
    <aside className="border-l border-border bg-surface-2/40 p-3 lg:sticky lg:top-0 lg:max-h-screen lg:overflow-y-auto">
      <p className="mb-2 text-2xs font-medium uppercase tracking-wide text-muted">
        {t('formDesigner.properties.typeProperties', { type: question.type })}
      </p>

      {/* Notes are display-only and the runtime renders just `label`,
          so for them we (a) relabel "Label" to "Note text" so authors
          stop hunting for a separate body field, (b) make it a
          multi-line textarea since note bodies are typically a
          paragraph, and (c) hide the Hint and Required fields below,
          which don't apply to a question that captures no value. */}
      {question.type === 'note' ? (
        <Field
          label={t('formDesigner.properties.noteText')}
          hint={t('formDesigner.properties.noteTextHint')}
        >
          <textarea
            rows={4}
            value={question.label}
            disabled={!canEdit}
            onChange={(e) => onChange({ label: e.target.value })}
            className={inputCls}
          />
        </Field>
      ) : (
        <Field label={t('formDesigner.properties.label')}>
          <input
            type="text"
            value={question.label}
            disabled={!canEdit}
            onChange={(e) => onChange({ label: e.target.value })}
            className={inputCls}
          />
        </Field>
      )}

      <Field
        label={t('formDesigner.properties.questionId')}
        hint={t('formDesigner.properties.questionIdHint')}
      >
        {/* #324: buffer locally and commit on blur / Enter. Editing
            the id per-keystroke would (a) commit every intermediate
            value as the column name, polluting the layer schema
            mid-edit, and (b) bounce the selection key when the user
            cleared the field, hiding the entire properties panel.
            Keyed on question.id so switching to a different question
            (or a successful commit) remounts the input with the new
            seed value. */}
        <BufferedIdInput
          key={`${question.id}`}
          initial={question.id}
          disabled={!canEdit}
          inputClassName={`${inputCls} font-mono`}
          onCommit={onRename}
        />
      </Field>

      {question.type === 'note' ? null : (
        <Field label={t('formDesigner.properties.hint')}>
          <textarea
            rows={2}
            value={question.hint ?? ''}
            disabled={!canEdit}
            onChange={(e) => onChange({ hint: e.target.value || undefined })}
            className={inputCls}
          />
        </Field>
      )}

      {/* Guidance hint (#166 Slice 5). Longer-form help shown behind
          a "More info" toggle in the runtime. Use for explanations
          the responder might want once but not on every render. */}
      {question.type === 'note' ? null : (
        <Field
          label={t('formDesigner.properties.guidanceHint')}
          hint={t('formDesigner.properties.guidanceHintDetail')}
        >
          <textarea
            rows={3}
            value={question.guidanceHint ?? ''}
            disabled={!canEdit}
            placeholder={t('formDesigner.properties.guidancePlaceholder')}
            onChange={(e) =>
              onChange({
                guidanceHint: e.target.value || undefined,
              } as Partial<Question>)
            }
            className={inputCls}
          />
        </Field>
      )}

      {/* Layout / display-only types don't capture a value, so
          "Required" is meaningless for them. Hiding the checkbox
          keeps authors from setting a flag the runtime would
          silently ignore. Covers note + divider + page + group +
          image-display + hidden (the last is interesting because
          a hidden question CAN carry a calculated value, but
          enforcing required on something the user can't see is a
          footgun the runtime currently doesn't even check). */}
      {isLayoutType(question.type) ? null : (
        <label className="mb-2 inline-flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={Boolean(question.required)}
            disabled={!canEdit}
            onChange={(e) => onChange({ required: e.target.checked })}
          />
          <span>{t('formDesigner.properties.required')}</span>
        </label>
      )}

      {question.type !== 'page' && question.type !== 'group' ? (
        <Field
          label={t('formDesigner.properties.width')}
          hint={t('formDesigner.properties.widthHint')}
        >
          <select
            value={question.layout?.width ?? 'full'}
            disabled={!canEdit}
            onChange={(e) => {
              const v = e.target.value as
                | 'full'
                | 'half'
                | 'third'
                | 'two-thirds'
                | 'quarter'
                | 'three-quarters';
              onChange({
                layout: v === 'full' ? undefined : { width: v },
              });
            }}
            className={inputCls}
          >
            <option value="full">{t('formDesigner.properties.widthFull')}</option>
            <option value="half">{t('formDesigner.properties.widthHalf')}</option>
            <option value="third">{t('formDesigner.properties.widthThird')}</option>
            <option value="two-thirds">
              {t('formDesigner.properties.widthTwoThirds')}
            </option>
            <option value="quarter">{t('formDesigner.properties.widthQuarter')}</option>
            <option value="three-quarters">
              {t('formDesigner.properties.widthThreeQuarters')}
            </option>
          </select>
        </Field>
      ) : null}

      {question.type === 'select-one' || question.type === 'select-many' ? (
        <ChoicesEditor
          choices={question.choices}
          canEdit={canEdit}
          onChange={(choices) => onChange({ choices } as Partial<Question>)}
        />
      ) : null}

      {question.type === 'matrix-single' || question.type === 'matrix-multi' ? (
        <MatrixEditor
          rows={question.rows}
          columns={question.columns}
          canEdit={canEdit}
          onChange={(patch) => onChange(patch as Partial<Question>)}
        />
      ) : null}

      {question.type === 'matrix-single' ? (
        <label className="mb-2 inline-flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={Boolean(question.perRowRequired)}
            disabled={!canEdit}
            onChange={(e) =>
              onChange({ perRowRequired: e.target.checked } as Partial<Question>)
            }
          />
          <span>{t('formDesigner.properties.perRowRequired')}</span>
        </label>
      ) : null}

      {question.type === 'matrix-multi' ? (
        <div className="mb-2 grid grid-cols-2 gap-2">
          <Field label={t('formDesigner.properties.minPerRow')}>
            <input
              type="number"
              min={0}
              value={question.perRowMinSelected ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  perRowMinSelected:
                    e.target.value === '' ? undefined : Number(e.target.value),
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
          <Field label={t('formDesigner.properties.maxPerRow')}>
            <input
              type="number"
              min={0}
              value={question.perRowMaxSelected ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  perRowMaxSelected:
                    e.target.value === '' ? undefined : Number(e.target.value),
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
        </div>
      ) : null}

      {question.type === 'matrix-dropdown' ? (
        <MatrixDropdownEditor
          rows={question.rows}
          columns={question.columns}
          canEdit={canEdit}
          onChange={(patch) => onChange(patch as Partial<Question>)}
        />
      ) : null}

      {question.type === 'matrix-rating' ? (
        <>
          <MatrixRowsEditor
            rows={question.rows}
            canEdit={canEdit}
            onChange={(rows) => onChange({ rows } as Partial<Question>)}
          />
          <div className="mb-2 grid grid-cols-2 gap-2">
            <Field label={t('formDesigner.properties.maxStars')}>
              <input
                type="number"
                min={1}
                max={10}
                value={question.max ?? 5}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({ max: Number(e.target.value) } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
            <Field label={t('formDesigner.properties.shape')}>
              <select
                value={question.shape ?? 'star'}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    shape: e.target.value as 'star' | 'heart' | 'thumb',
                  } as Partial<Question>)
                }
                className={inputCls}
              >
                <option value="star">{t('formDesigner.properties.shapeStar')}</option>
                <option value="heart">{t('formDesigner.properties.shapeHeart')}</option>
                <option value="thumb">{t('formDesigner.properties.shapeThumb')}</option>
              </select>
            </Field>
          </div>
          <label className="mb-2 inline-flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={Boolean(question.perRowRequired)}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({ perRowRequired: e.target.checked } as Partial<Question>)
              }
            />
            <span>{t('formDesigner.properties.perRowRequired')}</span>
          </label>
        </>
      ) : null}

      {question.type === 'ranking' ? (
        <>
          <ChoicesEditor
            choices={question.choices}
            canEdit={canEdit}
            onChange={(choices) => onChange({ choices } as Partial<Question>)}
          />
          <div className="mb-2 grid grid-cols-2 gap-2">
            <Field label={t('formDesigner.properties.minRanked')}>
              <input
                type="number"
                min={0}
                value={question.minRanked ?? ''}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    minRanked:
                      e.target.value === '' ? undefined : Number(e.target.value),
                  } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
            <Field label={t('formDesigner.properties.maxRanked')}>
              <input
                type="number"
                min={0}
                value={question.maxRanked ?? ''}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    maxRanked:
                      e.target.value === '' ? undefined : Number(e.target.value),
                  } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
          </div>
        </>
      ) : null}

      {question.type === 'number' || question.type === 'integer' ? (
        <div className="grid grid-cols-2 gap-2">
          {/* Browser <input type="number"> defaults to step="1", which
              quietly rejects decimals -- correct for an `integer`
              question, wrong for `number`, where authors legitimately
              want bounds like 0.5 or 99.99. step="any" lifts the
              integer constraint without locking a particular
              precision; integer keeps its explicit step={1}. */}
          <Field label={t('formDesigner.properties.min')}>
            <input
              type="number"
              step={question.type === 'number' ? 'any' : 1}
              value={question.min ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  min: e.target.value === '' ? undefined : Number(e.target.value),
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
          <Field label={t('formDesigner.properties.max')}>
            <input
              type="number"
              step={question.type === 'number' ? 'any' : 1}
              value={question.max ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  max: e.target.value === '' ? undefined : Number(e.target.value),
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
        </div>
      ) : null}

      {question.type === 'slider' ? (
        <>
          <div className="grid grid-cols-3 gap-2">
            <Field label={t('formDesigner.properties.min')}>
              <input
                type="number"
                step="any"
                value={question.min ?? ''}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    min: e.target.value === '' ? 0 : Number(e.target.value),
                  } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
            <Field label={t('formDesigner.properties.max')}>
              <input
                type="number"
                step="any"
                value={question.max ?? ''}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    max: e.target.value === '' ? 100 : Number(e.target.value),
                  } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
            <Field
              label={t('formDesigner.properties.step')}
              hint={t('formDesigner.properties.stepHint')}
            >
              <input
                type="number"
                step="any"
                min={0}
                value={question.step ?? ''}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    step: e.target.value === '' ? undefined : Number(e.target.value),
                  } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
          </div>
          <label className="mb-2 inline-flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={question.showValue !== false}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({ showValue: e.target.checked } as Partial<Question>)
              }
            />
            <span>{t('formDesigner.properties.showSliderValue')}</span>
          </label>
        </>
      ) : null}

      {question.type === 'text' ||
      question.type === 'multiline' ||
      question.type === 'email' ||
      question.type === 'url' ||
      question.type === 'regex' ? (
        <Field label={t('formDesigner.properties.maxLength')}>
          <input
            type="number"
            value={question.maxLength ?? ''}
            disabled={!canEdit}
            onChange={(e) =>
              onChange({
                maxLength: e.target.value === '' ? undefined : Number(e.target.value),
              } as Partial<Question>)
            }
            className={inputCls}
          />
        </Field>
      ) : null}

      {question.type === 'regex' ? (
        <RegexQuestionFields
          pattern={question.pattern}
          flags={question.flags}
          message={question.message}
          canEdit={canEdit}
          onChange={(patch) => onChange(patch as Partial<Question>)}
        />
      ) : null}

      {question.type === 'group' ? (
        <GroupRepeatEditor
          q={question}
          canEdit={canEdit}
          {...(hasAttachmentAncestor(form, question.id, layerSchema)
            ? {
                lockedReason: t('formDesigner.properties.repeatInAttachmentLocked'),
              }
            : {})}
          onChange={(repeat) => onChange({ repeat } as Partial<Question>)}
        />
      ) : null}

      {question.type === 'likert' ? (
        <>
          <Field
            label={t('formDesigner.properties.likertPoints')}
            hint={t('formDesigner.properties.likertPointsHint')}
          >
            <input
              type="number"
              min={2}
              max={10}
              value={question.points ?? 5}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({ points: Number(e.target.value) } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
          <div className="mb-2 grid grid-cols-2 gap-2">
            <Field label={t('formDesigner.properties.leftLabel')}>
              <input
                type="text"
                value={question.leftLabel ?? ''}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({ leftLabel: e.target.value || undefined } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
            <Field label={t('formDesigner.properties.rightLabel')}>
              <input
                type="text"
                value={question.rightLabel ?? ''}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({ rightLabel: e.target.value || undefined } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
          </div>
          <Field
            label={t('formDesigner.properties.centerLabel')}
            hint={t('formDesigner.properties.centerLabelHint')}
          >
            <input
              type="text"
              value={question.centerLabel ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({ centerLabel: e.target.value || undefined } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
        </>
      ) : null}

      {question.type === 'nps' ? (
        <Field
          label={t('formDesigner.properties.caption')}
          hint={t('formDesigner.properties.npsCaptionHint')}
        >
          <input
            type="text"
            value={question.caption ?? ''}
            disabled={!canEdit}
            onChange={(e) =>
              onChange({ caption: e.target.value || undefined } as Partial<Question>)
            }
            className={inputCls}
          />
        </Field>
      ) : null}

      {question.type === 'area-buffer' ? (
        <BufferSettings question={question} canEdit={canEdit} onChange={(patch) => onChange(patch as Partial<Question>)} />
      ) : null}

      {question.type === 'pick-feature' ? (
        <PickFeatureSettings
          formItemId={form.id}
          sourceItemId={question.sourceItemId}
          sourceLayerKey={question.sourceLayerKey}
          canEdit={canEdit}
          onChange={(patch) => onChange(patch as Partial<Question>)}
        />
      ) : null}

      {question.type === 'route' ? (
        <RouteSettings question={question} canEdit={canEdit} onChange={(patch) => onChange(patch as Partial<Question>)} />
      ) : null}

      {question.type === 'name' ? (
        <ComponentToggleEditor
          label={t('formDesigner.properties.components')}
          allComponents={[
            { value: 'prefix', label: t('formDesigner.properties.namePrefix') },
            { value: 'first', label: t('formDesigner.properties.nameFirst') },
            { value: 'middle', label: t('formDesigner.properties.nameMiddle') },
            { value: 'last', label: t('formDesigner.properties.nameLast') },
            { value: 'suffix', label: t('formDesigner.properties.nameSuffix') },
          ]}
          components={question.components ?? ['first', 'last']}
          requiredComponents={question.requiredComponents}
          canEdit={canEdit}
          onChangeComponents={(components) =>
            onChange({ components } as Partial<Question>)
          }
          onChangeRequired={(requiredComponents) =>
            onChange({
              requiredComponents:
                requiredComponents.length === 0 ? undefined : requiredComponents,
            } as Partial<Question>)
          }
        />
      ) : null}

      {question.type === 'file' ? (
        <>
          <div className="mb-2 grid grid-cols-2 gap-2">
            <Field label={t('formDesigner.properties.maxFiles')}>
              <input
                type="number"
                min={1}
                value={question.maxCount ?? 1}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    maxCount: Number(e.target.value),
                  } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
            <Field label={t('formDesigner.properties.maxBytes')}>
              <input
                type="number"
                min={0}
                value={question.maxBytes ?? ''}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    maxBytes:
                      e.target.value === '' ? undefined : Number(e.target.value),
                  } as Partial<Question>)
                }
                className={inputCls}
              />
            </Field>
          </div>
          <Field
            label={t('formDesigner.properties.accept')}
            hint={t('formDesigner.properties.acceptHint')}
          >
            <input
              type="text"
              value={question.accept ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  accept: e.target.value || undefined,
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
        </>
      ) : null}

      {question.type === 'audio' || question.type === 'video' ? (
        <div className="mb-2 grid grid-cols-3 gap-2">
          <Field label={t('formDesigner.properties.maxClips')}>
            <input
              type="number"
              min={1}
              value={question.maxCount ?? 1}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  maxCount: Number(e.target.value),
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
          <Field label={t('formDesigner.properties.maxBytes')}>
            <input
              type="number"
              min={0}
              value={question.maxBytes ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  maxBytes:
                    e.target.value === '' ? undefined : Number(e.target.value),
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
          <Field label={t('formDesigner.properties.maxSeconds')}>
            <input
              type="number"
              min={0}
              value={question.maxDurationSec ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  maxDurationSec:
                    e.target.value === '' ? undefined : Number(e.target.value),
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
        </div>
      ) : null}

      {question.type === 'image-display' || question.type === 'image-hotspot' ? (
        <Field label={t('formDesigner.properties.imageUrl')}>
          <input
            type="url"
            value={question.imageUrl}
            disabled={!canEdit}
            onChange={(e) =>
              onChange({ imageUrl: e.target.value } as Partial<Question>)
            }
            className={inputCls}
          />
        </Field>
      ) : null}

      {question.type === 'image-display' ? (
        <Field label={t('formDesigner.properties.caption')}>
          <input
            type="text"
            value={question.caption ?? ''}
            disabled={!canEdit}
            onChange={(e) =>
              onChange({ caption: e.target.value || undefined } as Partial<Question>)
            }
            className={inputCls}
          />
        </Field>
      ) : null}

      {question.type === 'image-hotspot' ? (
        <Field label={t('formDesigner.properties.maxPoints')}>
          <input
            type="number"
            min={1}
            max={50}
            value={question.maxPoints ?? 1}
            disabled={!canEdit}
            onChange={(e) =>
              onChange({ maxPoints: Number(e.target.value) } as Partial<Question>)
            }
            className={inputCls}
          />
        </Field>
      ) : null}

      {question.type === 'divider' ? (
        <Field label={t('formDesigner.properties.caption')}>
          <input
            type="text"
            value={question.caption ?? ''}
            disabled={!canEdit}
            onChange={(e) =>
              onChange({ caption: e.target.value || undefined } as Partial<Question>)
            }
            className={inputCls}
          />
        </Field>
      ) : null}

      {question.type === 'acknowledge' ? (
        <>
          <Field
            label={t('formDesigner.properties.body')}
            hint={t('formDesigner.properties.bodyHint')}
          >
            <textarea
              rows={4}
              value={question.body}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({ body: e.target.value } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
          <Field label={t('formDesigner.properties.agreeLabel')}>
            <input
              type="text"
              value={question.agreeLabel ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  agreeLabel: e.target.value || undefined,
                } as Partial<Question>)
              }
              className={inputCls}
            />
          </Field>
        </>
      ) : null}

      {question.type === 'hidden' ? (
        <Field
          label={t('formDesigner.properties.defaultValue')}
          hint={t('formDesigner.properties.defaultValueHint')}
        >
          <input
            type="text"
            value={
              question.defaultValue === null || question.defaultValue === undefined
                ? ''
                : String(question.defaultValue)
            }
            disabled={!canEdit}
            onChange={(e) =>
              onChange({
                defaultValue: e.target.value === '' ? undefined : e.target.value,
              } as Partial<Question>)
            }
            className={inputCls}
          />
        </Field>
      ) : null}

      {question.type === 'image-choice' ? (
        <>
          <label className="mb-2 inline-flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={Boolean(question.multi)}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({ multi: e.target.checked } as Partial<Question>)
              }
            />
            <span>{t('formDesigner.properties.allowMultipleSelections')}</span>
          </label>
          <ImageChoicesEditor
            choices={question.choices}
            canEdit={canEdit}
            onChange={(choices) => onChange({ choices } as Partial<Question>)}
          />
        </>
      ) : null}

      {question.type === 'address' ? (
        <ComponentToggleEditor
          label={t('formDesigner.properties.components')}
          allComponents={[
            { value: 'street1', label: t('formDesigner.properties.addressStreet1') },
            { value: 'street2', label: t('formDesigner.properties.addressStreet2') },
            { value: 'city', label: t('formDesigner.properties.addressCity') },
            { value: 'region', label: t('formDesigner.properties.addressRegion') },
            { value: 'postal', label: t('formDesigner.properties.addressPostal') },
            { value: 'country', label: t('formDesigner.properties.addressCountry') },
          ]}
          components={
            question.components ?? [
              'street1',
              'street2',
              'city',
              'region',
              'postal',
              'country',
            ]
          }
          requiredComponents={question.requiredComponents}
          canEdit={canEdit}
          onChangeComponents={(components) =>
            onChange({ components } as Partial<Question>)
          }
          onChangeRequired={(requiredComponents) =>
            onChange({
              requiredComponents:
                requiredComponents.length === 0 ? undefined : requiredComponents,
            } as Partial<Question>)
          }
        />
      ) : null}

      <details className="mt-3 rounded-md border border-border bg-surface-1 p-2 text-xs">
        <summary className="cursor-pointer text-muted">
          {t('formDesigner.properties.conditionalLogic')}
        </summary>
        <div className="mt-2 space-y-3">
          {/* `key` forces a fresh editor instance when the selected
              question changes. The editor holds local row state
              (so partially-filled rows survive across "Add
              condition" clicks); without the key, that local state
              would leak across questions. */}
          <ExpressionEditor
            key={`${question.id}:visibleIf`}
            label={t('formDesigner.properties.visibleIf')}
            value={question.visibleIf}
            // Exclude the current question. A "visible if Species
            // equals X" expression on the Species question itself is
            // a self-reference: technically defined (it reads its own
            // captured value) but almost always an authoring mistake.
            // The legitimate use-case (hide a calculated read-only
            // field based on its own computed value) is rare enough
            // that we'd rather force the author to introduce a
            // helper field than expose the footgun by default.
            allFields={collectFieldRefs(form).filter(
              (f) => f.id !== question.id,
            )}
            disabled={!canEdit}
            onChange={(visibleIf) => onChange({ visibleIf })}
          />
          {/* Constraint (validation) -- new in #162 Slice 1. The
              schema has supported `constraint?: Expression` on
              QuestionBase for a while, but the designer never
              exposed it. Wired through the same row-based editor as
              Visible-if so the two affordances behave the same.
              Self-reference is fine here: a constraint OF COURSE
              reads the question's own value (it's "is this answer
              valid"). */}
          <ExpressionEditor
            key={`${question.id}:constraint`}
            label={t('formDesigner.properties.validIf')}
            value={question.constraint}
            allFields={collectFieldRefs(form)}
            disabled={!canEdit}
            onChange={(constraint) =>
              onChange({ constraint } as Partial<Question>)
            }
          />
          {/* Calculate -- #164 Slice 3. Any question type that
              captures a value can opt in to being computed. When set,
              the runtime evaluates the expression after every
              response change and forces the question read-only.
              Hidden for layout / display-only types since they don't
              hold a value to compute. */}
          {isLayoutType(question.type) ? null : (
            <ExpressionEditor
              key={`${question.id}:calculate`}
              label={t('formDesigner.properties.calculate')}
              value={question.calculate}
              // Self-reference is allowed but pointless (would loop).
              // Filter the current question out to nudge authors
              // toward a sensible expression; if they really want
              // self-reference they can switch to the Builder modal
              // which doesn't filter.
              allFields={collectFieldRefs(form).filter(
                (f) => f.id !== question.id,
              )}
              disabled={!canEdit}
              onChange={(calculate) =>
                onChange({ calculate } as Partial<Question>)
              }
            />
          )}
          <VisibilityCycleNotice form={form} questionId={question.id} />
          <ReverseDependentsPanel form={form} questionId={question.id} />
        </div>
      </details>
    </aside>
  );
}

/**
 * Warns when the selected question sits on a visibility cycle (#1007):
 * a "visible if" that reads a question whose own "visible if" leads
 * back to this one. The form still works the same everywhere, but which
 * of them shows is arbitrary, so the author should break the ring.
 */
function VisibilityCycleNotice({
  form,
  questionId,
}: {
  form: FormSchema;
  questionId: QuestionId;
}) {
  const t = useT();
  const cycle = useMemo(() => {
    const edges = new Map<string, Set<string>>();
    for (const q of walkAllQuestions(form.questions)) {
      edges.set(q.id, expressionRefs(q.visibleIf));
    }
    return visibilityCycleOf(edges, questionId);
  }, [form, questionId]);
  if (!cycle) return null;
  return (
    <div
      role="alert"
      className="rounded border border-amber-500/50 bg-amber-500/10 p-2 text-2xs text-ink-1"
    >
      {t('formDesigner.dependents.cycle', { ids: cycle.join(', ') })}
    </div>
  );
}

/**
 * "Referenced by" panel (#166 Slice 5). Walks the form looking for
 * any question whose visibleIf / constraint / calculate / readOnly
 * expression mentions the selected question's id, and lists them so
 * the author can see at a glance who depends on this field before
 * renaming or deleting it.
 *
 * Pure visual; the actual dependency-extraction logic for items is
 * elsewhere (server-side dependency-extractor.ts). Here we just walk
 * the in-progress form's tree, recursively crawling Expressions and
 * Operands for `ref`s that match.
 */
function ReverseDependentsPanel({
  form,
  questionId,
}: {
  form: FormSchema;
  questionId: QuestionId;
}) {
  const t = useT();
  const dependents = collectDependents(form, questionId);
  if (dependents.length === 0) return null;
  return (
    <div className="rounded border border-border bg-surface-2/30 p-2 text-2xs">
      <p className="mb-1 font-medium uppercase tracking-wide text-muted">
        {t('formDesigner.dependents.heading', { count: dependents.length })}
      </p>
      <ul className="space-y-0.5">
        {dependents.map((d) => (
          <li key={`${d.id}:${d.usage}`} className="flex items-center gap-1.5">
            <span className="rounded bg-surface-1 px-1 py-px font-mono text-2xs text-muted">
              {t(`formDesigner.dependents.usage.${d.usage}`)}
            </span>
            <span className="truncate text-ink-1">
              {d.label || t('formDesigner.expressionEditor.unlabeled')}
            </span>
            <span className="font-mono text-muted">{d.id}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface DependentRecord {
  id: string;
  label: string;
  usage: 'visibleIf' | 'validIf' | 'calculate' | 'readOnly';
}

/** Walk the form, returning every question whose expression-shaped
 *  field references `target`. */
function collectDependents(
  form: FormSchema,
  target: QuestionId,
): DependentRecord[] {
  const out: DependentRecord[] = [];
  for (const q of walkAllQuestions(form.questions)) {
    if (q.id === target) continue;
    if (expressionRefs(q.visibleIf).has(target)) {
      out.push({ id: q.id, label: q.label, usage: 'visibleIf' });
    }
    if (expressionRefs(q.constraint).has(target)) {
      out.push({ id: q.id, label: q.label, usage: 'validIf' });
    }
    if (q.calculate && expressionRefs(q.calculate).has(target)) {
      out.push({ id: q.id, label: q.label, usage: 'calculate' });
    }
    // readOnly can be a boolean or an Expression
    if (
      typeof q.readOnly === 'object' &&
      q.readOnly !== null &&
      expressionRefs(q.readOnly as Expression).has(target)
    ) {
      out.push({ id: q.id, label: q.label, usage: 'readOnly' });
    }
  }
  return out;
}

function* walkAllQuestions(qs: Question[]): Iterable<Question> {
  for (const q of qs) {
    yield q;
    if (q.type === 'group') yield* walkAllQuestions(q.children);
  }
}

/** Walk an Expression / Operand tree, collecting every `ref` id. */
function expressionRefs(expr: Expression | undefined): Set<string> {
  const out = new Set<string>();
  if (!expr) return out;
  function walk(e: Expression): void {
    switch (e.op) {
      case 'eq':
      case 'neq':
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
      case 'in':
      case 'matches':
      case 'add':
      case 'sub':
      case 'mul':
      case 'div':
        walkOperand(e.left);
        walkOperand(e.right);
        break;
      case 'and':
      case 'or':
        for (const o of e.operands) walk(o);
        break;
      case 'not':
        walk(e.operand);
        break;
      case 'between':
        walkOperand(e.value);
        walkOperand(e.min);
        walkOperand(e.max);
        break;
      case 'concat':
        for (const o of e.operands) walkOperand(o);
        break;
      case 'if':
        walk(e.condition);
        walkOperand(e.then);
        walkOperand(e.else);
        break;
    }
  }
  function walkOperand(op: { ref?: string; value?: unknown; call?: string; args?: unknown[] }): void {
    if ('ref' in op && typeof op.ref === 'string') out.add(op.ref);
    if ('args' in op && Array.isArray(op.args)) {
      for (const a of op.args) {
        if (a && typeof a === 'object') {
          walkOperand(a as { ref?: string; value?: unknown; call?: string; args?: unknown[] });
        }
      }
    }
  }
  walk(expr);
  return out;
}

/**
 * Richer field reference for pickers in the expression editor: id,
 * label, type, and the "parent path" (the chain of group labels
 * leading to the question, "/"-separated). Two questions sharing a
 * label are still distinguishable because the dropdown also shows
 * the id and the parent path. This replaces the older
 * `collectIdLabelPairs` which collapsed duplicate labels into an
 * indistinguishable mush in the visible-if dropdown -- the symptom
 * Matt called out (two "Group" / "Photo" entries sitting next to
 * each other with no way to tell them apart).
 */
interface FieldRef {
  id: string;
  label: string;
  type: QuestionType;
  parentPath: string; // empty for top-level questions
  /**
   * Choice values for select-one / select-many questions whose
   * choices live inline on the question (#290). Used by the
   * expression builder's value picker so authors don't have to
   * type the value verbatim. Empty / undefined for questions whose
   * choices come from a shared pick_list (those get a free-text
   * input until we resolve the pick_list at design time, which is
   * a follow-up).
   */
  choices?: Array<{ value: string; label: string }>;
}

function collectFieldRefs(form: FormSchema): FieldRef[] {
  const out: FieldRef[] = [];
  function walk(qs: Question[], path: string[]) {
    for (const q of qs) {
      const ref: FieldRef = {
        id: q.id,
        label: q.label,
        type: q.type,
        parentPath: path.join(' / '),
      };
      if (
        (q.type === 'select-one' || q.type === 'select-many') &&
        Array.isArray(q.choices) &&
        q.choices.length > 0
      ) {
        ref.choices = q.choices.map((c) => ({
          value: String(c.value),
          label: c.label,
        }));
      }
      out.push(ref);
      if (q.type === 'group') {
        walk(q.children, [...path, q.label || q.id]);
      }
    }
  }
  walk(form.questions, []);
  return out;
}


function GroupRepeatEditor({
  q,
  canEdit,
  lockedReason,
  onChange,
}: {
  q: Extract<Question, { type: 'group' }>;
  canEdit: boolean;
  /**
   * If set, the repeat toggle is force-disabled and the reason is
   * shown to the author. Used today to keep authors from making a
   * group repeat when it's nested inside an attachment group: the
   * data model treats one attachment row as one repeat instance,
   * and "repeat inside attachment" would imply attachment-of-
   * attachment, which isn't supported.
   */
  lockedReason?: string;
  onChange: (repeat: Extract<Question, { type: 'group' }>['repeat']) => void;
}) {
  const t = useT();
  const enabled = Boolean(q.repeat);
  const locked = Boolean(lockedReason);
  return (
    <div className="mt-2 rounded-md border border-border bg-surface-1 p-2 text-xs">
      <label className="inline-flex items-center gap-2">
        <input
          type="checkbox"
          checked={enabled}
          disabled={!canEdit || locked}
          onChange={(e) =>
            onChange(
              e.target.checked
                ? {
                    min: 0,
                    addLabel: t('formDesigner.repeat.addAnotherPlaceholder'),
                  }
                : undefined,
            )
          }
        />
        <span>{t('formDesigner.repeat.toggle')}</span>
      </label>
      {locked ? (
        <p className="mt-1 rounded border border-warn/30 bg-warn/10 px-2 py-1 text-2xs text-warn">
          {lockedReason}
        </p>
      ) : null}
      {enabled && q.repeat ? (
        <div className="mt-2 grid grid-cols-2 gap-2">
          <Field label={t('formDesigner.repeat.minInstances')}>
            <input
              type="number"
              min={0}
              value={q.repeat.min ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  ...q.repeat,
                  min: e.target.value === '' ? undefined : Number(e.target.value),
                })
              }
              className={inputCls}
            />
          </Field>
          <Field label={t('formDesigner.repeat.maxInstances')}>
            <input
              type="number"
              min={0}
              value={q.repeat.max ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                onChange({
                  ...q.repeat,
                  max: e.target.value === '' ? undefined : Number(e.target.value),
                })
              }
              className={inputCls}
            />
          </Field>
          <div className="col-span-2">
            <Field label={t('formDesigner.repeat.addAnotherLabel')}>
              <input
                type="text"
                value={q.repeat.addLabel ?? ''}
                disabled={!canEdit}
                placeholder={t('formDesigner.repeat.addAnotherPlaceholder')}
                onChange={(e) =>
                  onChange({
                    ...q.repeat,
                    addLabel: e.target.value || undefined,
                  })
                }
                className={inputCls}
              />
            </Field>
          </div>
        </div>
      ) : (
        <p className="mt-1 text-2xs text-muted">{t('formDesigner.repeat.offHint')}</p>
      )}
    </div>
  );
}

/**
 * Shared input chrome without a width. Rows that place a fixed-width
 * input beside a `flex-1` one (choice value + label, matrix rows and
 * columns) must not inherit `w-full`: it conflicts with `w-20`/`w-24`,
 * and when `w-full` wins the first input takes the whole row and the
 * label input is squeezed to a sliver.
 */
const inputBaseCls =
  'block rounded-md border border-border bg-surface-1 px-2 py-1 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60';

const inputCls = `${inputBaseCls} w-full`;

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="mb-2 block text-xs">
      <span className="mb-0.5 block uppercase tracking-wide text-muted">
        {label}
      </span>
      {children}
      {hint ? <p className="mt-0.5 text-2xs text-muted">{hint}</p> : null}
    </label>
  );
}

/** An area buffer question's distances. Authors type metres; where the browser's region uses feet, the feet are shown beside them. */
function BufferSettings({
  question,
  canEdit,
  onChange,
}: {
  question: Extract<Question, { type: 'area-buffer' }>;
  canEdit: boolean;
  onChange: (patch: { defaultDistanceMeters?: number | undefined; maxDistanceMeters?: number | undefined; lockDistance?: boolean | undefined }) => void;
}) {
  const t = useT();
  const [system, setSystem] = useState<'metric' | 'imperial'>('metric');
  useEffect(() => setSystem(profileUnitSystem()), []);
  const feet = (m: number | undefined) => (system === 'imperial' && m !== undefined ? `${Math.round(m * 3.28084).toLocaleString()} ft` : null);
  const start = question.defaultDistanceMeters;
  const max = question.maxDistanceMeters;
  const read = (raw: string, floor: number): number | undefined => {
    const n = Number(raw);
    return raw === '' || !(n > 0) ? undefined : Math.min(Math.max(n, floor), MAX_BUFFER_DISTANCE_M);
  };
  return (
    <>
      <div className="mb-2 grid grid-cols-2 gap-2">
        <Field label={t('formDesigner.properties.bufferDefault')} hint={[t('formDesigner.properties.bufferDefaultHint'), feet(start)].filter(Boolean).join(' ')}>
          <input
            type="number"
            min={1}
            max={max ?? MAX_BUFFER_DISTANCE_M}
            value={start ?? ''}
            disabled={!canEdit}
            onChange={(e) => onChange({ defaultDistanceMeters: read(e.target.value, 0) })}
            className={inputCls}
          />
        </Field>
        <Field label={t('formDesigner.properties.bufferMax')} hint={[t('formDesigner.properties.bufferMaxHint'), feet(max)].filter(Boolean).join(' ')}>
          <input
            type="number"
            min={1}
            max={MAX_BUFFER_DISTANCE_M}
            value={max ?? ''}
            disabled={!canEdit}
            onChange={(e) => onChange({ maxDistanceMeters: read(e.target.value, 1) })}
            className={inputCls}
          />
        </Field>
      </div>
      {start !== undefined && max !== undefined && start > max ? (
        <p role="status" className="mb-2 text-2xs text-ink-1">{t('formDesigner.properties.bufferStartAboveMax')}</p>
      ) : null}
      <label className="mb-2 flex items-start gap-2 text-xs">
        <input
          type="checkbox"
          checked={question.lockDistance === true}
          disabled={!canEdit}
          onChange={(e) => onChange({ lockDistance: e.target.checked ? true : undefined })}
          className="mt-0.5 h-3.5 w-3.5 cursor-pointer"
        />
        <span>
          <span className="font-medium text-ink-1">{t('formDesigner.properties.bufferLock')}</span>
          <span className="block text-2xs text-muted">{t('formDesigner.properties.bufferLockHint')}</span>
        </span>
      </label>
    </>
  );
}

/**
 * Where a pick-a-feature question reads from: a data layer item (and its sublayer when it has more than one). Only
 * layers the author can see are listed. The form stores the reference to the picked feature, never its values.
 */
/** How widely an item is shared, narrowest first. */
const ACCESS_RANK: Record<string, number> = { private: 0, org: 1, public: 2 };

function PickFeatureSettings({
  formItemId,
  sourceItemId,
  sourceLayerKey,
  canEdit,
  onChange,
}: {
  formItemId: string;
  sourceItemId: string;
  sourceLayerKey: string | undefined;
  canEdit: boolean;
  onChange: (patch: { sourceItemId?: string; sourceLayerKey?: string | undefined }) => void;
}) {
  const t = useT();
  const [layers, setLayers] = useState<LayerListItem[]>([]);
  const [sublayers, setSublayers] = useState<Array<{ key: string; name: string }>>([]);
  const [failed, setFailed] = useState(false);
  // Whether the chosen layer can still be opened by the author, and how widely it and this form are shared.
  const [sourceGone, setSourceGone] = useState(false);
  const [sourceAccess, setSourceAccess] = useState<string | null>(null);
  const [formAccess, setFormAccess] = useState<string | null>(null);
  const [formGroups, setFormGroups] = useState<string[]>([]);
  const [sourceGroups, setSourceGroups] = useState<string[]>([]);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${encodeURIComponent(formItemId)}`);
        if (!res.ok) return;
        const item = (await res.json()) as { access?: string; shares?: Array<{ principalType?: string; principalId?: string }> };
        if (live) {
          setFormAccess(item.access ?? null);
          setFormGroups((item.shares ?? []).filter((x) => x.principalType === 'group' && x.principalId).map((x) => x.principalId!));
        }
      } catch {
        // The warning below is only a help; no answer means no warning.
      }
    })();
    return () => {
      live = false;
    };
  }, [formItemId]);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch('/api/portal/items?lite=1&type=data_layer');
        if (!res.ok) throw new Error(String(res.status));
        const items = (await res.json()) as LayerListItem[];
        if (live) setLayers(items);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    setSourceGone(false);
    setSourceAccess(null);
    setSourceGroups([]);
    if (!sourceItemId) {
      setSublayers([]);
      return;
    }
    let live = true;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${encodeURIComponent(sourceItemId)}`);
        if (res.status === 403 || res.status === 404) {
          if (live) {
            setSourceGone(true);
            setSublayers([]);
          }
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const item = (await res.json()) as { access?: string; shares?: Array<{ principalType?: string; principalId?: string }>; data?: { layers?: RawSublayer[] } };
        if (live) {
          setSourceAccess(item.access ?? null);
          setSourceGroups((item.shares ?? []).filter((x) => x.principalType === 'group' && x.principalId).map((x) => x.principalId!));
        }
        const found = (item.data?.layers ?? []).flatMap((l) => {
          const key = l.id ?? l.key;
          return key ? [{ key, name: l.label ?? l.name ?? key }] : [];
        });
        if (live) setSublayers(found);
      } catch {
        if (live) setSublayers([]);
      }
    })();
    return () => {
      live = false;
    };
  }, [sourceItemId]);

  return (
    <>
      <Field label={t('formDesigner.properties.pickSource')} hint={t('formDesigner.properties.pickSourceHint')}>
        <select
          value={sourceItemId}
          disabled={!canEdit}
          onChange={(e) => onChange({ sourceItemId: e.target.value, sourceLayerKey: undefined })}
          className={inputCls}
        >
          <option value="">{t('formDesigner.properties.pickSourceNone')}</option>
          {sourceItemId && !layers.some((l) => l.id === sourceItemId) ? <option value={sourceItemId}>{sourceItemId}</option> : null}
          {layers.map((l) => (
            <option key={l.id} value={l.id}>
              {l.title}
            </option>
          ))}
        </select>
        {failed ? <p className="mt-0.5 text-2xs text-danger">{t('formDesigner.errors.loadLayers')}</p> : null}
        {sourceGone ? <p role="alert" className="mt-0.5 text-2xs text-danger">{t('formDesigner.properties.pickSourceGone')}</p> : null}
        {!sourceGone && sourceItemId && sublayers.length > 0 && sourceLayerKey && !sublayers.some((l) => l.key === sourceLayerKey) ? (
          <p role="alert" className="mt-0.5 text-2xs text-danger">{t('formDesigner.properties.pickSublayerGone')}</p>
        ) : null}
        {sourceAccess !== null && formAccess !== null && ACCESS_RANK[formAccess] !== undefined && ACCESS_RANK[sourceAccess] !== undefined && (ACCESS_RANK[formAccess]! > ACCESS_RANK[sourceAccess]! ||
          (sourceAccess === 'private' && formGroups.some((g) => !sourceGroups.includes(g)))) ? (
          <p role="status" className="mt-0.5 text-2xs text-ink-1">{t('formDesigner.properties.pickSourceNarrower')}</p>
        ) : null}
      </Field>
      {sublayers.length > 1 ? (
        <Field label={t('formDesigner.properties.pickSublayer')}>
          <select
            value={sourceLayerKey && sublayers.some((l) => l.key === sourceLayerKey) ? sourceLayerKey : (sourceLayerKey ?? sublayers[0]!.key)}
            disabled={!canEdit}
            onChange={(e) => onChange({ sourceLayerKey: e.target.value })}
            className={inputCls}
          >
            {sublayers.map((l) => (
              <option key={l.key} value={l.key}>
                {l.name}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
    </>
  );
}

/** A route question's stops and ways of travelling. The portal draws the line when a record is saved. */
const ROUTE_WAYS = ['auto', 'pedestrian', 'bicycle'] as const;

function RouteSettings({
  question,
  canEdit,
  onChange,
}: {
  question: Extract<Question, { type: 'route' }>;
  canEdit: boolean;
  onChange: (patch: {
    minWaypoints?: number | undefined;
    maxWaypoints?: number | undefined;
    profile?: 'auto' | 'pedestrian' | 'bicycle' | undefined;
    profiles?: Array<'auto' | 'pedestrian' | 'bicycle'> | undefined;
  }) => void;
}) {
  const t = useT();
  const offered = (question.profiles ?? []).length > 0 ? (question.profiles ?? []) : [...ROUTE_WAYS];
  const read = (raw: string): number | undefined => {
    const n = Math.floor(Number(raw));
    return raw === '' || !Number.isFinite(n) ? undefined : Math.min(Math.max(n, 2), 10);
  };
  const toggle = (way: (typeof ROUTE_WAYS)[number], on: boolean) => {
    const next = ROUTE_WAYS.filter((w) => (w === way ? on : offered.includes(w)));
    if (next.length === 0) return;
    onChange({ profiles: next.length === ROUTE_WAYS.length ? undefined : next });
  };
  const start = routeProfileOf(question.profile) ?? offered[0] ?? 'auto';
  return (
    <>
      <div className="mb-2 grid grid-cols-2 gap-2">
        <Field label={t('formDesigner.properties.routeMinStops')} hint={t('formDesigner.properties.routeStopsHint')}>
          <input
            type="number"
            min={2}
            max={10}
            value={question.minWaypoints ?? ''}
            disabled={!canEdit}
            onChange={(e) => onChange({ minWaypoints: read(e.target.value) })}
            className={inputCls}
          />
        </Field>
        <Field label={t('formDesigner.properties.routeMaxStops')} hint={t('formDesigner.properties.routeStopsHint')}>
          <input
            type="number"
            min={2}
            max={10}
            value={question.maxWaypoints ?? ''}
            disabled={!canEdit}
            onChange={(e) => onChange({ maxWaypoints: read(e.target.value) })}
            className={inputCls}
          />
        </Field>
      </div>
      <fieldset className="mb-2">
        <legend className="mb-0.5 text-xs uppercase tracking-wide text-muted">{t('formDesigner.properties.routeProfiles')}</legend>
        <div className="flex flex-wrap gap-3">
          {ROUTE_WAYS.map((way) => (
            <label key={way} className="flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={offered.includes(way)}
                disabled={!canEdit}
                onChange={(e) => toggle(way, e.target.checked)}
                className="h-3.5 w-3.5 cursor-pointer"
              />
              {t(`formDesigner.properties.route${way === 'auto' ? 'Auto' : way === 'pedestrian' ? 'Pedestrian' : 'Bicycle'}`)}
            </label>
          ))}
        </div>
        <p className="mt-0.5 text-2xs text-muted">{t('formDesigner.properties.routeProfilesHint')}</p>
      </fieldset>
      {offered.length > 1 ? (
        <Field label={t('formDesigner.properties.routeStart')}>
          <select
            value={offered.includes(start) ? start : offered[0]}
            disabled={!canEdit}
            onChange={(e) => onChange({ profile: e.target.value as 'auto' | 'pedestrian' | 'bicycle' })}
            className={inputCls}
          >
            {offered.map((way) => (
              <option key={way} value={way}>
                {t(`formDesigner.properties.route${way === 'auto' ? 'Auto' : way === 'pedestrian' ? 'Pedestrian' : 'Bicycle'}`)}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
    </>
  );
}

function ChoicesEditor({
  choices,
  canEdit,
  onChange,
}: {
  choices: Choice[];
  canEdit: boolean;
  onChange: (next: Choice[]) => void;
}) {
  const t = useT();
  return (
    <div className="mb-2">
      <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
        {t('formDesigner.choices.heading')}
      </p>
      <div className="space-y-1">
        {choices.map((c, i) => (
          <div key={i} className="flex items-center gap-1">
            <input
              type="text"
              value={c.value}
              placeholder={t('formDesigner.choices.valuePlaceholder')}
              disabled={!canEdit}
              onChange={(e) =>
                onChange(
                  choices.map((cc, ii) =>
                    ii === i ? { ...cc, value: e.target.value } : cc,
                  ),
                )
              }
              className={`${inputBaseCls} font-mono w-24 shrink-0`}
            />
            <input
              type="text"
              value={c.label}
              placeholder={t('formDesigner.choices.labelPlaceholder')}
              disabled={!canEdit}
              onChange={(e) =>
                onChange(
                  choices.map((cc, ii) =>
                    ii === i ? { ...cc, label: e.target.value } : cc,
                  ),
                )
              }
              className={`${inputBaseCls} min-w-0 flex-1`}
            />
            {canEdit ? (
              <button
                type="button"
                onClick={() => onChange(choices.filter((_, ii) => ii !== i))}
                className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                aria-label={t('formDesigner.choices.removeAria')}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            ) : null}
          </div>
        ))}
        {canEdit ? (
          <button
            type="button"
            onClick={() =>
              onChange([
                ...choices,
                {
                  value: `option_${choices.length + 1}`,
                  label: t('formDesigner.choices.defaultOption', {
                    n: choices.length + 1,
                  }),
                },
              ])
            }
            className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2"
          >
            <Plus className="h-3 w-3" />
            {t('formDesigner.choices.add')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function MatrixEditor({
  rows,
  columns,
  canEdit,
  onChange,
}: {
  rows: { id: string; label: string }[];
  columns: { value: string; label: string }[];
  canEdit: boolean;
  onChange: (
    patch: { rows?: typeof rows; columns?: typeof columns },
  ) => void;
}) {
  const t = useT();
  return (
    <div className="mb-3 space-y-3">
      <div>
        <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
          {t('formDesigner.matrix.rows')}
        </p>
        <div className="space-y-1">
          {rows.map((r, i) => (
            <div key={i} className="flex items-center gap-1">
              <input
                type="text"
                value={r.id}
                placeholder={t('formDesigner.matrix.rowIdPlaceholder')}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    rows: rows.map((rr, ii) =>
                      ii === i ? { ...rr, id: e.target.value } : rr,
                    ),
                  })
                }
                className={`${inputBaseCls} font-mono w-20 shrink-0`}
              />
              <input
                type="text"
                value={r.label}
                placeholder={t('formDesigner.matrix.rowLabelPlaceholder')}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    rows: rows.map((rr, ii) =>
                      ii === i ? { ...rr, label: e.target.value } : rr,
                    ),
                  })
                }
                className={`${inputBaseCls} min-w-0 flex-1`}
              />
              {canEdit ? (
                <button
                  type="button"
                  onClick={() =>
                    onChange({ rows: rows.filter((_, ii) => ii !== i) })
                  }
                  className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                  aria-label={t('formDesigner.matrix.removeRowAria')}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              ) : null}
            </div>
          ))}
          {canEdit ? (
            <button
              type="button"
              onClick={() =>
                onChange({
                  rows: [
                    ...rows,
                    {
                      id: `row_${rows.length + 1}`,
                      label: t('formDesigner.matrix.defaultStatement', {
                        n: rows.length + 1,
                      }),
                    },
                  ],
                })
              }
              className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2"
            >
              <Plus className="h-3 w-3" />
              {t('formDesigner.matrix.addRow')}
            </button>
          ) : null}
        </div>
      </div>

      <div>
        <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
          {t('formDesigner.matrix.columns')}
        </p>
        <div className="space-y-1">
          {columns.map((c, i) => (
            <div key={i} className="flex items-center gap-1">
              <input
                type="text"
                value={c.value}
                placeholder={t('formDesigner.choices.valuePlaceholder')}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    columns: columns.map((cc, ii) =>
                      ii === i ? { ...cc, value: e.target.value } : cc,
                    ),
                  })
                }
                className={`${inputBaseCls} font-mono w-20 shrink-0`}
              />
              <input
                type="text"
                value={c.label}
                placeholder={t('formDesigner.choices.labelPlaceholder')}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange({
                    columns: columns.map((cc, ii) =>
                      ii === i ? { ...cc, label: e.target.value } : cc,
                    ),
                  })
                }
                className={`${inputBaseCls} min-w-0 flex-1`}
              />
              {canEdit ? (
                <button
                  type="button"
                  onClick={() =>
                    onChange({
                      columns: columns.filter((_, ii) => ii !== i),
                    })
                  }
                  className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                  aria-label={t('formDesigner.matrix.removeColumnAria')}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              ) : null}
            </div>
          ))}
          {canEdit ? (
            <button
              type="button"
              onClick={() =>
                onChange({
                  columns: [
                    ...columns,
                    {
                      value: `option_${columns.length + 1}`,
                      label: t('formDesigner.choices.defaultOption', {
                        n: columns.length + 1,
                      }),
                    },
                  ],
                })
              }
              className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2"
            >
              <Plus className="h-3 w-3" />
              {t('formDesigner.matrix.addColumn')}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function MatrixRowsEditor({
  rows,
  canEdit,
  onChange,
}: {
  rows: { id: string; label: string }[];
  canEdit: boolean;
  onChange: (next: typeof rows) => void;
}) {
  const t = useT();
  return (
    <div className="mb-3">
      <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
        {t('formDesigner.matrix.rows')}
      </p>
      <div className="space-y-1">
        {rows.map((r, i) => (
          <div key={i} className="flex items-center gap-1">
            <input
              type="text"
              value={r.id}
              placeholder={t('formDesigner.matrix.rowIdPlaceholder')}
              disabled={!canEdit}
              onChange={(e) =>
                onChange(
                  rows.map((rr, ii) =>
                    ii === i ? { ...rr, id: e.target.value } : rr,
                  ),
                )
              }
              className={`${inputBaseCls} font-mono w-20 shrink-0`}
            />
            <input
              type="text"
              value={r.label}
              placeholder={t('formDesigner.matrix.rowLabelPlaceholder')}
              disabled={!canEdit}
              onChange={(e) =>
                onChange(
                  rows.map((rr, ii) =>
                    ii === i ? { ...rr, label: e.target.value } : rr,
                  ),
                )
              }
              className={`${inputBaseCls} min-w-0 flex-1`}
            />
            {canEdit ? (
              <button
                type="button"
                onClick={() => onChange(rows.filter((_, ii) => ii !== i))}
                className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                aria-label={t('formDesigner.matrix.removeRowAria')}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            ) : null}
          </div>
        ))}
        {canEdit ? (
          <button
            type="button"
            onClick={() =>
              onChange([
                ...rows,
                {
                  id: `row_${rows.length + 1}`,
                  label: t('formDesigner.matrix.defaultItem', {
                    n: rows.length + 1,
                  }),
                },
              ])
            }
            className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2"
          >
            <Plus className="h-3 w-3" />
            {t('formDesigner.matrix.addRow')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Editor for `matrix-dropdown` columns. Each column has its own
 * choices, so the component is a stack of {column header, column
 * choices editor} blocks rather than the flat list MatrixEditor uses.
 */
function MatrixDropdownEditor({
  rows,
  columns,
  canEdit,
  onChange,
}: {
  rows: { id: string; label: string }[];
  columns: { value: string; label: string; choices: Choice[] }[];
  canEdit: boolean;
  onChange: (
    patch: { rows?: typeof rows; columns?: typeof columns },
  ) => void;
}) {
  const t = useT();
  return (
    <div className="mb-3 space-y-3">
      <MatrixRowsEditor
        rows={rows}
        canEdit={canEdit}
        onChange={(next) => onChange({ rows: next })}
      />
      <div>
        <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
          {t('formDesigner.matrix.dropdownColumnsHeading')}
        </p>
        <div className="space-y-2">
          {columns.map((c, i) => (
            <div key={i} className="rounded-md border border-border bg-surface-1 p-2">
              <div className="mb-1 flex items-center gap-1">
                <input
                  type="text"
                  value={c.value}
                  placeholder={t('formDesigner.choices.valuePlaceholder')}
                  disabled={!canEdit}
                  onChange={(e) =>
                    onChange({
                      columns: columns.map((cc, ii) =>
                        ii === i ? { ...cc, value: e.target.value } : cc,
                      ),
                    })
                  }
                  className={`${inputBaseCls} font-mono w-20 shrink-0`}
                />
                <input
                  type="text"
                  value={c.label}
                  placeholder={t('formDesigner.choices.labelPlaceholder')}
                  disabled={!canEdit}
                  onChange={(e) =>
                    onChange({
                      columns: columns.map((cc, ii) =>
                        ii === i ? { ...cc, label: e.target.value } : cc,
                      ),
                    })
                  }
                  className={`${inputBaseCls} min-w-0 flex-1`}
                />
                {canEdit ? (
                  <button
                    type="button"
                    onClick={() =>
                      onChange({ columns: columns.filter((_, ii) => ii !== i) })
                    }
                    className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                    aria-label={t('formDesigner.matrix.removeColumnAria')}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
              <ChoicesEditor
                choices={c.choices}
                canEdit={canEdit}
                onChange={(choices) =>
                  onChange({
                    columns: columns.map((cc, ii) =>
                      ii === i ? { ...cc, choices } : cc,
                    ),
                  })
                }
              />
            </div>
          ))}
          {canEdit ? (
            <button
              type="button"
              onClick={() =>
                onChange({
                  columns: [
                    ...columns,
                    {
                      value: `col_${columns.length + 1}`,
                      label: t('formDesigner.matrix.defaultColumn', {
                        n: columns.length + 1,
                      }),
                      choices: [
                        {
                          value: 'option_1',
                          label: t('formDesigner.choices.defaultOption', { n: 1 }),
                        },
                        {
                          value: 'option_2',
                          label: t('formDesigner.choices.defaultOption', { n: 2 }),
                        },
                      ],
                    },
                  ],
                })
              }
              className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2"
            >
              <Plus className="h-3 w-3" />
              {t('formDesigner.matrix.addColumn')}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Toggle which components a composite question (name / address)
 * surfaces, plus which of those are required. Two checkboxes per
 * row: "Show" and "Required". Required implies Show.
 */
/**
 * Variant of ChoicesEditor that exposes an `imageUrl` per choice
 * (and optional alt text). Same value/label inputs sit on the top
 * row, image URL underneath.
 */
function ImageChoicesEditor({
  choices,
  canEdit,
  onChange,
}: {
  choices: { value: string; label: string; imageUrl: string; alt?: string }[];
  canEdit: boolean;
  onChange: (next: typeof choices) => void;
}) {
  const t = useT();
  return (
    <div className="mb-2">
      <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
        {t('formDesigner.choices.imageHeading')}
      </p>
      <div className="space-y-2">
        {choices.map((c, i) => (
          <div key={i} className="rounded-md border border-border bg-surface-1 p-2">
            <div className="mb-1 flex items-center gap-1">
              <input
                type="text"
                value={c.value}
                placeholder={t('formDesigner.choices.valuePlaceholder')}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange(
                    choices.map((cc, ii) =>
                      ii === i ? { ...cc, value: e.target.value } : cc,
                    ),
                  )
                }
                className={`${inputBaseCls} font-mono w-24 shrink-0`}
              />
              <input
                type="text"
                value={c.label}
                placeholder={t('formDesigner.choices.labelPlaceholder')}
                disabled={!canEdit}
                onChange={(e) =>
                  onChange(
                    choices.map((cc, ii) =>
                      ii === i ? { ...cc, label: e.target.value } : cc,
                    ),
                  )
                }
                className={`${inputBaseCls} min-w-0 flex-1`}
              />
              {canEdit ? (
                <button
                  type="button"
                  onClick={() => onChange(choices.filter((_, ii) => ii !== i))}
                  className="rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                  aria-label={t('formDesigner.choices.removeAria')}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              ) : null}
            </div>
            <input
              type="url"
              value={c.imageUrl}
              placeholder={t('formDesigner.choices.imageUrlPlaceholder')}
              disabled={!canEdit}
              onChange={(e) =>
                onChange(
                  choices.map((cc, ii) =>
                    ii === i ? { ...cc, imageUrl: e.target.value } : cc,
                  ),
                )
              }
              className={inputCls}
            />
          </div>
        ))}
        {canEdit ? (
          <button
            type="button"
            onClick={() =>
              onChange([
                ...choices,
                {
                  value: `option_${choices.length + 1}`,
                  label: t('formDesigner.choices.defaultOption', {
                    n: choices.length + 1,
                  }),
                  imageUrl: '',
                },
              ])
            }
            className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2"
          >
            <Plus className="h-3 w-3" />
            {t('formDesigner.choices.add')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ComponentToggleEditor<T extends string>({
  label,
  allComponents,
  components,
  requiredComponents,
  canEdit,
  onChangeComponents,
  onChangeRequired,
}: {
  label: string;
  allComponents: { value: T; label: string }[];
  components: T[];
  requiredComponents: T[] | undefined;
  canEdit: boolean;
  onChangeComponents: (next: T[]) => void;
  onChangeRequired: (next: T[]) => void;
}) {
  const t = useT();
  const shown = new Set(components);
  const required = new Set(requiredComponents ?? []);
  return (
    <div className="mb-3">
      <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
        {label}
      </p>
      <div className="space-y-1">
        {allComponents.map((c) => (
          <div key={c.value} className="flex items-center justify-between gap-2 text-xs">
            <span className="flex-1 truncate">{c.label}</span>
            <label className="inline-flex items-center gap-1 text-2xs">
              <input
                type="checkbox"
                checked={shown.has(c.value)}
                disabled={!canEdit}
                onChange={(e) => {
                  if (e.target.checked) {
                    onChangeComponents([
                      ...allComponents
                        .map((x) => x.value)
                        .filter((v) => shown.has(v) || v === c.value),
                    ]);
                  } else {
                    onChangeComponents(components.filter((v) => v !== c.value));
                    if (required.has(c.value)) {
                      onChangeRequired(
                        Array.from(required).filter((v) => v !== c.value),
                      );
                    }
                  }
                }}
              />
              <span>{t('formDesigner.componentsEditor.show')}</span>
            </label>
            <label className="inline-flex items-center gap-1 text-2xs">
              <input
                type="checkbox"
                checked={required.has(c.value)}
                disabled={!canEdit || !shown.has(c.value)}
                onChange={(e) => {
                  if (e.target.checked) {
                    onChangeRequired([...Array.from(required), c.value]);
                  } else {
                    onChangeRequired(
                      Array.from(required).filter((v) => v !== c.value),
                    );
                  }
                }}
              />
              <span>{t('formDesigner.componentsEditor.required')}</span>
            </label>
          </div>
        ))}
      </div>
    </div>
  );
}

function useComparisonOperators() {
  const t = useT();
  return useMemo(
    () =>
      COMPARISON_OPERATOR_SPECS.map((spec) => ({
        ...spec,
        label: t(`formDesigner.expressionEditor.ops.${spec.op}`),
      })),
    [t],
  );
}

/**
 * Inline expression editor (Slice 1 of #162). Row-based. Each row is
 * a single comparison (`field op value`); rows join with AND or OR.
 * Composes/decomposes against the AST `Expression` type. For shapes
 * the editor doesn't model (function calls, nested and/or, etc.) we
 * fall back to a "complex expression" banner so we never silently
 * destroy an expression we can't round-trip.
 *
 * Slice 2 brings a modal Expression Builder reachable from the
 * "Builder" button next to the heading; Slices 3+ extend to
 * calculate / default / readOnly / quick-start shortcuts.
 */
function ExpressionEditor({
  label,
  value,
  allFields,
  disabled,
  onChange,
}: {
  label: string;
  value: Expression | undefined;
  allFields: FieldRef[];
  disabled: boolean;
  onChange: (next: Expression | undefined) => void;
}) {
  const t = useT();
  // Local state for the row list. We can't derive this from `value`
  // on every render because composeExpression intentionally drops
  // rows whose `ref` is empty -- a freshly-added row has no ref yet,
  // so it would never persist back through `value` and the "Add
  // condition" button would appear to do nothing.
  //
  // The parent wraps each ExpressionEditor in a `key` keyed by
  // question id + slot, so when the user selects a different
  // question the component remounts and re-initialises from the new
  // `value`. That keeps state per-question without us having to
  // diff `value` against local state in an effect.
  const initial = decomposeExpression(value);
  const [rows, setRows] = useState<ConditionRow[]>(initial?.rows ?? []);
  const [combinator, setCombinator] = useState<'and' | 'or'>(
    initial?.combinator ?? 'and',
  );
  // "Complex fallback" stays sticky for the lifetime of the component
  // unless the user explicitly clears. Local state so the banner
  // doesn't flicker on each re-render.
  const [showComplexFallback, setShowComplexFallback] = useState(
    initial === null,
  );
  // Slice 2 (#163): Modal builder for expressions richer than the
  // inline can model -- nested groups, future function calls, etc.
  // Stays closed by default; opening it always works regardless of
  // whether the inline or the complex fallback is showing.
  const [builderOpen, setBuilderOpen] = useState(false);

  const update = (
    nextRows: ConditionRow[],
    nextCombinator: 'and' | 'or' = combinator,
  ) => {
    setRows(nextRows);
    setCombinator(nextCombinator);
    onChange(composeExpression(nextCombinator, nextRows));
  };

  // Save handler used by the modal builder. The modal returns an
  // Expression (or undefined). We try to round-trip it through the
  // simpler inline view; if it fits the inline shape we drop the
  // complex fallback, otherwise we keep the fallback so the inline
  // doesn't lie about the saved structure.
  const saveFromBuilder = (next: Expression | undefined) => {
    onChange(next);
    setBuilderOpen(false);
    const d = decomposeExpression(next);
    if (d) {
      setRows(d.rows);
      setCombinator(d.combinator);
      setShowComplexFallback(false);
    } else {
      setShowComplexFallback(true);
    }
  };

  if (showComplexFallback) {
    return (
      <div>
        <div className="mb-0.5 flex items-center justify-between">
          <p className="text-2xs uppercase tracking-wide text-muted">
            {label}
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => setBuilderOpen(true)}
            className="text-2xs text-accent hover:underline disabled:opacity-50"
          >
            {t('formDesigner.expressionEditor.builder')}
          </button>
        </div>
        <div className="rounded border border-warn/30 bg-warn/10 p-2 text-2xs text-warn">
          <p className="mb-1">{t('formDesigner.expressionEditor.complexFallback')}</p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setRows([]);
              setCombinator('and');
              setShowComplexFallback(false);
              onChange(undefined);
            }}
            className="inline-flex items-center gap-1 rounded border border-warn/40 bg-surface-1 px-1.5 py-0.5 text-2xs hover:bg-warn/20 disabled:opacity-50"
          >
            {t('formDesigner.expressionEditor.clearAndStartOver')}
          </button>
        </div>
        {builderOpen ? (
          <ExpressionBuilderModal
            label={label}
            initial={value}
            allFields={allFields}
            onClose={() => setBuilderOpen(false)}
            onSave={saveFromBuilder}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div>
      <div className="mb-0.5 flex items-center justify-between gap-2">
        <p className="text-2xs uppercase tracking-wide text-muted">{label}</p>
        <div className="flex items-center gap-2">
          {rows.length >= 2 ? (
            <select
              value={combinator}
              disabled={disabled}
              onChange={(e) =>
                update(rows, e.target.value as 'and' | 'or')
              }
              className="rounded border border-border bg-surface-1 px-1 py-0.5 text-2xs"
            >
              <option value="and">{t('formDesigner.expressionBuilder.matchAll')}</option>
              <option value="or">{t('formDesigner.expressionBuilder.matchAny')}</option>
            </select>
          ) : null}
          <button
            type="button"
            disabled={disabled}
            onClick={() => setBuilderOpen(true)}
            className="text-2xs text-accent hover:underline disabled:opacity-50"
          >
            {t('formDesigner.expressionEditor.builder')}
          </button>
        </div>
      </div>
      <ul className="space-y-1">
        {rows.length === 0 ? (
          <li className="rounded border border-dashed border-border bg-surface-2/40 px-2 py-1.5 text-2xs text-muted">
            {t('formDesigner.expressionEditor.noConditions')}
          </li>
        ) : (
          rows.map((row, idx) => (
            <li key={idx}>
              <ConditionRowEditor
                row={row}
                allFields={allFields}
                disabled={disabled}
                onChange={(next) => {
                  const r = rows.slice();
                  r[idx] = next;
                  update(r);
                }}
                onRemove={() => {
                  const r = rows.slice();
                  r.splice(idx, 1);
                  update(r);
                }}
              />
            </li>
          ))
        )}
      </ul>
      <button
        type="button"
        disabled={disabled}
        onClick={() => update([...rows, DEFAULT_ROW()])}
        className="mt-1 inline-flex items-center gap-1 text-2xs text-accent hover:underline disabled:opacity-50"
      >
        <Plus className="h-3 w-3" />
        {t('formDesigner.expressionEditor.addCondition')}
      </button>
      {builderOpen ? (
        <ExpressionBuilderModal
          label={label}
          initial={value}
          allFields={allFields}
          onClose={() => setBuilderOpen(false)}
          onSave={saveFromBuilder}
        />
      ) : null}
    </div>
  );
}

function ConditionRowEditor({
  row,
  allFields,
  disabled,
  onChange,
  onRemove,
}: {
  row: ConditionRow;
  allFields: FieldRef[];
  disabled: boolean;
  onChange: (next: ConditionRow) => void;
  onRemove: () => void;
}) {
  const t = useT();
  const comparisonOperators = useComparisonOperators();
  const opMeta =
    comparisonOperators.find((o) => o.op === row.op) ?? comparisonOperators[0]!;
  // Pick the matching field once so the value editor can specialize on
  // its question type (#290). Boolean questions get true / false;
  // select-one / select-many with inline choices get a dropdown of
  // those choices. Other types fall back to a free-text input.
  const refField = row.ref ? allFields.find((f) => f.id === row.ref) : null;
  // Helper that renders the right-hand-side value editor based on
  // the field's type. Falls back to the original text input when the
  // type doesn't have a constrained value set.
  const renderValueEditor = () => {
    if (!refField) {
      return (
        <input
          type="text"
          value={row.value}
          placeholder={t('formDesigner.expressionEditor.valuePlaceholder')}
          disabled={disabled || !row.ref}
          onChange={(e) => onChange({ ...row, value: e.target.value })}
          className={inputCls}
        />
      );
    }
    if (refField.type === 'boolean') {
      return (
        <select
          value={row.value}
          disabled={disabled}
          onChange={(e) => onChange({ ...row, value: e.target.value })}
          className={inputCls}
        >
          <option value="">--</option>
          <option value="true">{t('formDesigner.expressionEditor.trueOption')}</option>
          <option value="false">{t('formDesigner.expressionEditor.falseOption')}</option>
        </select>
      );
    }
    if (
      (refField.type === 'select-one' || refField.type === 'select-many') &&
      refField.choices &&
      refField.choices.length > 0
    ) {
      return (
        <select
          value={row.value}
          disabled={disabled}
          onChange={(e) => onChange({ ...row, value: e.target.value })}
          className={inputCls}
        >
          <option value="">--</option>
          {refField.choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      );
    }
    if (refField.type === 'date') {
      return (
        <input
          type="date"
          value={row.value}
          disabled={disabled}
          onChange={(e) => onChange({ ...row, value: e.target.value })}
          className={inputCls}
        />
      );
    }
    if (refField.type === 'datetime') {
      return (
        <input
          type="datetime-local"
          value={row.value}
          disabled={disabled}
          onChange={(e) => onChange({ ...row, value: e.target.value })}
          className={inputCls}
        />
      );
    }
    if (refField.type === 'integer' || refField.type === 'number') {
      return (
        <input
          type="number"
          step={refField.type === 'integer' ? '1' : 'any'}
          value={row.value}
          placeholder={t('formDesigner.expressionEditor.valuePlaceholder')}
          disabled={disabled}
          onChange={(e) => onChange({ ...row, value: e.target.value })}
          className={inputCls}
        />
      );
    }
    return (
      <input
        type="text"
        value={row.value}
        placeholder={t('formDesigner.expressionEditor.valuePlaceholder')}
        disabled={disabled || !row.ref}
        onChange={(e) => onChange({ ...row, value: e.target.value })}
        className={inputCls}
      />
    );
  };
  return (
    <div className="grid grid-cols-[1fr_auto] gap-1">
      <div className="space-y-1">
        <FieldPicker
          value={row.ref}
          allFields={allFields}
          disabled={disabled}
          onChange={(ref) => onChange({ ...row, ref })}
        />
        <div className="grid grid-cols-[auto_1fr] gap-1">
          <select
            value={row.op}
            disabled={disabled}
            onChange={(e) =>
              onChange({ ...row, op: e.target.value as ComparisonOp })
            }
            className="rounded border border-border bg-surface-1 px-1 py-0.5 text-2xs"
          >
            {comparisonOperators.map((o) => (
              <option key={o.op} value={o.op}>
                {o.label}
              </option>
            ))}
          </select>
          {opMeta.rhsKind === 'none' ? (
            <span />
          ) : opMeta.rhsKind === 'range' ? (
            <div className="grid grid-cols-2 gap-1">
              <input
                type="text"
                value={row.min}
                placeholder={t('formDesigner.expressionEditor.minPlaceholder')}
                disabled={disabled || !row.ref}
                onChange={(e) => onChange({ ...row, min: e.target.value })}
                className={inputCls}
              />
              <input
                type="text"
                value={row.max}
                placeholder={t('formDesigner.expressionEditor.maxPlaceholder')}
                disabled={disabled || !row.ref}
                onChange={(e) => onChange({ ...row, max: e.target.value })}
                className={inputCls}
              />
            </div>
          ) : (
            renderValueEditor()
          )}
        </div>
      </div>
      <button
        type="button"
        disabled={disabled}
        onClick={onRemove}
        aria-label={t('formDesigner.expressionBuilder.removeConditionAria')}
        className="self-start rounded p-1 text-muted hover:bg-surface-2 hover:text-danger disabled:opacity-50"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/**
 * Field picker (dropdown of question references). Resolves the
 * duplicate-label issue by:
 *
 *   - Always showing the id alongside the label, so two questions
 *     labeled "Photo" can be told apart by id ("photo" vs "photo_2").
 *   - Grouping by parent path via <optgroup>, so a question inside
 *     a group is visually scoped to that group.
 *
 * Selection is by id. The runtime AST also stores ids -- this is
 * never lossy because every form has a unique-id invariant.
 */
function FieldPicker({
  value,
  allFields,
  disabled,
  onChange,
}: {
  value: string;
  allFields: FieldRef[];
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const t = useT();
  // Group fields by parentPath. Top-level (parentPath === '') goes
  // first un-grouped; everything else gets an <optgroup>.
  const topLevel: FieldRef[] = [];
  const byPath = new Map<string, FieldRef[]>();
  for (const f of allFields) {
    if (f.parentPath === '') topLevel.push(f);
    else {
      const list = byPath.get(f.parentPath) ?? [];
      list.push(f);
      byPath.set(f.parentPath, list);
    }
  }
  const renderOption = (f: FieldRef) => (
    <option key={f.id} value={f.id}>
      {(f.label || t('formDesigner.expressionEditor.unlabeled')) +
        ` · ${f.type} · ${f.id}`}
    </option>
  );
  return (
    <select
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className={inputCls}
    >
      <option value="">{t('formDesigner.expressionBuilder.pickQuestion')}</option>
      {topLevel.map(renderOption)}
      {Array.from(byPath.entries()).map(([path, fs]) => (
        <optgroup key={path} label={path}>
          {fs.map(renderOption)}
        </optgroup>
      ))}
    </select>
  );
}

// ---- Expression builder modal (#163, Slice 2) -----------------
//
// The inline ExpressionEditor handles a flat list of comparison rows
// joined by AND or OR. Some forms need more than that: nested groups
// like `(A or B) and (C or D)`, or function calls (planned for Slice
// 4). This modal builder gives authors a richer visual surface for
// those cases. It produces the same `Expression` AST the runtime
// already evaluates -- no string parser, no separate format.
//
// Data model for the modal: a `Rule` is either a single ConditionRow
// or a nested `RuleGroup`. `RuleTree` is the top level (a combinator
// + a list of rules). Mapping to the AST is straightforward: a tree
// emits `{ op: combinator, operands: [...] }` (or a single comparison
// when there's one rule).

/**
 * Quick-start templates for the modal builder (Slice 4, #165). Each
 * appends a pre-shaped row to the tree's top-level rules. The author
 * still picks the field via the row's dropdown -- we just save them
 * the operator + value-shape decisions for the common patterns.
 *
 * Patterns that need a function call on the left (Min length via
 * len(), Selected option via selected(), etc.) aren't represented
 * here yet because ConditionRow only models a `ref` left side. Those
 * land alongside a value-mode editor for calculate / defaultValue
 * in a future slice.
 */
type QuickStart = 'not-empty' | 'equals' | 'range' | 'regex';

function insertQuickStartRow(
  setTree: (next: RuleTree) => void,
  tree: RuleTree,
  allFields: FieldRef[],
  kind: QuickStart,
): void {
  const ref = allFields[0]?.id ?? '';
  const row: ConditionRow = (() => {
    switch (kind) {
      case 'not-empty':
        return { ...DEFAULT_ROW(), ref, op: 'notEmpty' };
      case 'equals':
        return { ...DEFAULT_ROW(), ref, op: 'eq', value: '' };
      case 'range':
        return { ...DEFAULT_ROW(), ref, op: 'between', min: '', max: '' };
      case 'regex':
        return { ...DEFAULT_ROW(), ref, op: 'matches', value: '' };
    }
  })();
  setTree({
    combinator: tree.combinator,
    rules: [...tree.rules, { kind: 'row', row }],
  });
}

/**
 * Modal "Expression Builder" reachable via the "Builder" link on
 * each ExpressionEditor heading. Two-column body: tree editor on
 * the left, reference panel (Fields / Operators / Functions) on
 * the right. Done writes back through `onSave(Expression | undefined)`.
 *
 * Only the Fields tab is interactive in Slice 2 -- it has search,
 * but click-to-insert lands in Slice 4 alongside the function
 * library. Operators and Functions tabs are reference-only for now
 * so the panel architecture is in place when Slice 4 turns it on.
 */
function ExpressionBuilderModal({
  label,
  initial,
  allFields,
  onClose,
  onSave,
}: {
  label: string;
  initial: Expression | undefined;
  allFields: FieldRef[];
  onClose: () => void;
  onSave: (next: Expression | undefined) => void;
}) {
  const t = useT();
  const [tree, setTree] = useState<RuleTree>(() => treeFromExpression(initial));
  const [tab, setTab] = useState<'fields' | 'operators' | 'functions'>(
    'fields',
  );
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        size="xl"
        className="grid grid-rows-[auto_1fr_auto] overflow-hidden bg-surface-0 p-0 shadow-xl"
        style={{ height: '80vh', maxHeight: 640 }}
      >
        <header className="border-b border-border bg-surface-1 px-4 py-2 pr-12">
          <p className="text-2xs uppercase tracking-wide text-muted">
            {t('formDesigner.expressionBuilder.title')}
          </p>
          <DialogTitle className="text-sm font-medium text-ink-0">
            {label}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t('formDesigner.expressionBuilder.descriptionSr')}
          </DialogDescription>
        </header>
        <div className="grid grid-cols-1 divide-border overflow-y-auto md:grid-cols-[1fr_280px] md:divide-x md:overflow-hidden">
          <div className="flex min-h-0 flex-col overflow-hidden">
            {/* Slice 4 (#165): quick-start shortcuts. Each button
                inserts a pre-shaped row at the end of the tree's
                current top-level rules, so the author skips the
                operator-and-value typing. The buttons that need a
                target field assume the FIRST field in `allFields`;
                the author retunes the picker afterwards if needed.
                Anything that requires a function call on the left
                (Min length via len(), Selected option via selected(),
                etc.) is a follow-up -- those need a richer row that
                can take an Operand on the left, which lands when the
                modal grows a value-mode editor for calculate. */}
            <div className="flex flex-wrap gap-1.5 border-b border-border bg-surface-1/40 px-4 py-2 text-2xs">
              <span className="self-center text-muted">
                {t('formDesigner.expressionBuilder.quickStart')}
              </span>
              <button
                type="button"
                onClick={() => insertQuickStartRow(setTree, tree, allFields, 'not-empty')}
                className="rounded border border-border bg-surface-0 px-2 py-0.5 hover:bg-surface-2"
              >
                {t('formDesigner.expressionBuilder.requiredNotEmpty')}
              </button>
              <button
                type="button"
                onClick={() => insertQuickStartRow(setTree, tree, allFields, 'equals')}
                className="rounded border border-border bg-surface-0 px-2 py-0.5 hover:bg-surface-2"
              >
                {t('formDesigner.expressionBuilder.equalsValue')}
              </button>
              <button
                type="button"
                onClick={() => insertQuickStartRow(setTree, tree, allFields, 'range')}
                className="rounded border border-border bg-surface-0 px-2 py-0.5 hover:bg-surface-2"
              >
                {t('formDesigner.expressionBuilder.rangeBetween')}
              </button>
              <button
                type="button"
                onClick={() => insertQuickStartRow(setTree, tree, allFields, 'regex')}
                className="rounded border border-border bg-surface-0 px-2 py-0.5 hover:bg-surface-2"
              >
                {t('formDesigner.expressionBuilder.regexPattern')}
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-4">
              <RuleTreeEditor
                tree={tree}
                allFields={allFields}
                onChange={setTree}
              />
            </div>
          </div>
          <aside className="flex min-h-0 flex-col bg-surface-1">
            <nav className="flex border-b border-border text-xs">
              {(
                [
                  ['fields', t('formDesigner.expressionBuilder.tabFields')],
                  ['operators', t('formDesigner.expressionBuilder.tabOperators')],
                  ['functions', t('formDesigner.expressionBuilder.tabFunctions')],
                ] as const
              ).map(([key, lbl]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={`flex-1 px-3 py-2 ${
                    tab === key
                      ? 'border-b-2 border-accent text-ink-0'
                      : 'text-muted hover:text-ink-1'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </nav>
            <div className="min-h-0 flex-1 overflow-auto p-3 text-xs">
              {tab === 'fields' ? (
                <FieldsReferencePanel
                  allFields={allFields}
                  onPick={(fieldId) =>
                    setTree((cur) => ({
                      combinator: cur.combinator,
                      rules: [
                        ...cur.rules,
                        {
                          kind: 'row',
                          row: {
                            ...DEFAULT_ROW(),
                            ref: fieldId,
                            op: 'eq',
                          },
                        },
                      ],
                    }))
                  }
                />
              ) : tab === 'operators' ? (
                <OperatorsReferencePanel
                  onPick={(op) =>
                    setTree((cur) => ({
                      combinator: cur.combinator,
                      rules: [
                        ...cur.rules,
                        {
                          kind: 'row',
                          row: {
                            ...DEFAULT_ROW(),
                            ref: allFields[0]?.id ?? '',
                            op,
                          },
                        },
                      ],
                    }))
                  }
                />
              ) : (
                <FunctionsReferencePanel />
              )}
            </div>
          </aside>
        </div>
        <DialogFooter className="bg-surface-1">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border bg-surface-0 px-3 py-1 text-xs hover:bg-surface-2"
          >
            {t('formDesigner.expressionBuilder.cancel')}
          </button>
          <button
            type="button"
            onClick={() => onSave(treeToExpression(tree))}
            className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-foreground hover:opacity-90"
          >
            {t('formDesigner.expressionBuilder.save')}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Recursive editor for a RuleTree. Renders the tree's combinator
 * selector + each rule. Rules are either condition rows (rendered
 * via ConditionRowEditor) or nested groups (rendered via
 * RuleTreeEditor again, indented). Two add buttons at every level:
 * "+ Condition" and "+ Group".
 */
function RuleTreeEditor({
  tree,
  allFields,
  onChange,
  depth = 0,
}: {
  tree: RuleTree;
  allFields: FieldRef[];
  onChange: (next: RuleTree) => void;
  depth?: number;
}) {
  const t = useT();
  const update = (rules: Rule[], combinator = tree.combinator) => {
    onChange({ combinator, rules });
  };
  return (
    <div
      className={
        depth === 0
          ? ''
          : 'rounded-md border border-dashed border-border bg-surface-1/40 p-2'
      }
    >
      <div className="mb-2 flex items-center gap-2 text-2xs text-muted">
        <span className="uppercase tracking-wide">
          {t('formDesigner.expressionBuilder.when')}
        </span>
        <select
          value={tree.combinator}
          onChange={(e) =>
            update(tree.rules, e.target.value as 'and' | 'or')
          }
          className="rounded border border-border bg-surface-1 px-1 py-0.5"
        >
          <option value="and">{t('formDesigner.expressionBuilder.matchAll')}</option>
          <option value="or">{t('formDesigner.expressionBuilder.matchAny')}</option>
        </select>
        <span>{t('formDesigner.expressionBuilder.of')}</span>
      </div>
      <ul className="space-y-2">
        {tree.rules.length === 0 ? (
          <li className="rounded border border-dashed border-border bg-surface-2/40 px-2 py-2 text-2xs text-muted">
            {t('formDesigner.expressionBuilder.noConditionsInGroup')}
          </li>
        ) : (
          tree.rules.map((rule, idx) => (
            <li key={idx} className="grid grid-cols-[1fr_auto] gap-2">
              {rule.kind === 'raw' ? (
                <>
                  {/* An expression the rows cannot show. Kept as it
                      is and written back unchanged on Save. */}
                  <p className="rounded border border-warn/30 bg-warn/10 px-2 py-1 text-2xs text-warn">
                    {t('formDesigner.expressionBuilder.rawRule')}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      const r = tree.rules.slice();
                      r.splice(idx, 1);
                      update(r);
                    }}
                    aria-label={t('formDesigner.expressionBuilder.removeConditionAria')}
                    className="self-start rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : rule.kind === 'row' ? (
                <ConditionRowEditor
                  row={rule.row}
                  allFields={allFields}
                  disabled={false}
                  onChange={(row) => {
                    const r = tree.rules.slice();
                    r[idx] = { kind: 'row', row };
                    update(r);
                  }}
                  onRemove={() => {
                    const r = tree.rules.slice();
                    r.splice(idx, 1);
                    update(r);
                  }}
                />
              ) : (
                <div className="grid grid-cols-[1fr_auto] gap-2">
                  <RuleTreeEditor
                    tree={{
                      combinator: rule.combinator,
                      rules: rule.rules,
                    }}
                    allFields={allFields}
                    depth={depth + 1}
                    onChange={(next) => {
                      const r = tree.rules.slice();
                      r[idx] = {
                        kind: 'group',
                        combinator: next.combinator,
                        rules: next.rules,
                      };
                      update(r);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const r = tree.rules.slice();
                      r.splice(idx, 1);
                      update(r);
                    }}
                    aria-label={t('formDesigner.expressionBuilder.removeGroupAria')}
                    className="self-start rounded p-1 text-muted hover:bg-surface-2 hover:text-danger"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              {rule.kind === 'row' ? null : null}
            </li>
          ))
        )}
      </ul>
      <div className="mt-2 flex items-center gap-3">
        <button
          type="button"
          onClick={() =>
            update([...tree.rules, { kind: 'row', row: DEFAULT_ROW() }])
          }
          className="inline-flex items-center gap-1 text-2xs text-accent hover:underline"
        >
          <Plus className="h-3 w-3" />
          {t('formDesigner.expressionBuilder.addConditionButton')}
        </button>
        <button
          type="button"
          onClick={() =>
            update([
              ...tree.rules,
              {
                kind: 'group',
                combinator: tree.combinator === 'and' ? 'or' : 'and',
                rules: [{ kind: 'row', row: DEFAULT_ROW() }],
              },
            ])
          }
          className="inline-flex items-center gap-1 text-2xs text-accent hover:underline"
        >
          <Plus className="h-3 w-3" />
          {t('formDesigner.expressionBuilder.addGroupButton')}
        </button>
      </div>
    </div>
  );
}

/**
 * Right-panel reference: list of fields with search. Pure reference
 * for Slice 2 -- click-to-insert lands in Slice 4. The list itself
 * is still useful: authors looking for a field can scan here without
 * scrolling the row's dropdown.
 */
function FieldsReferencePanel({
  allFields,
  onPick,
}: {
  allFields: FieldRef[];
  /** Click-to-insert handler. Adds a fresh equals-row referencing
   *  the picked field at the end of the top-level rule list. (#291) */
  onPick: (fieldId: string) => void;
}) {
  const t = useT();
  const [q, setQ] = useState('');
  const filtered = q
    ? allFields.filter(
        (f) =>
          f.label.toLowerCase().includes(q.toLowerCase()) ||
          f.id.toLowerCase().includes(q.toLowerCase()),
      )
    : allFields;
  return (
    <div>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t('formDesigner.expressionBuilder.searchFieldsPlaceholder')}
        className={inputCls}
      />
      <p className="mt-1 text-2xs text-muted">
        {t('formDesigner.expressionBuilder.fieldsInsertHint')}
      </p>
      <ul className="mt-2 space-y-1">
        {filtered.length === 0 ? (
          <li className="px-2 py-1 text-2xs text-muted">
            {t('formDesigner.expressionBuilder.noFieldsMatch')}
          </li>
        ) : (
          filtered.map((f) => (
            <li key={f.id}>
              <button
                type="button"
                onClick={() => onPick(f.id)}
                className="w-full rounded border border-border bg-surface-0 px-2 py-1 text-left hover:border-accent hover:bg-accent/5 focus:border-accent focus:bg-accent/5 focus:outline-hidden"
              >
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-surface-2 px-1 py-px font-mono text-2xs uppercase text-muted">
                    {f.type}
                  </span>
                  <span className="truncate text-xs text-ink-0">
                    {f.label || t('formDesigner.expressionEditor.unlabeled')}
                  </span>
                </div>
                <p className="mt-0.5 truncate font-mono text-2xs text-muted">
                  {f.id}
                  {f.parentPath ? ` - ${f.parentPath}` : ''}
                </p>
              </button>
            </li>
          ))
        )}
      </ul>
    </div>
  );
}

/** Operators reference panel: pure list, informational. Slice 4 turns
 *  this into click-to-wrap-current-rule. */
function OperatorsReferencePanel({
  onPick,
}: {
  /** Insert a new row using this op (and the first available
   *  field). Comparison ops map directly; logical ops are tree
   *  combinators rather than row ops, so they're click-disabled
   *  and remain informational. (#291) */
  onPick: (op: ComparisonOp) => void;
}) {
  const t = useT();
  const comparison: ComparisonOp[] = [
    'eq',
    'neq',
    'gt',
    'gte',
    'lt',
    'lte',
    'in',
    'between',
    'matches',
    'notEmpty',
  ];
  const logical: Array<{ name: string; hint: string }> = [
    {
      name: t('formDesigner.expressionBuilder.logicalAllMatch'),
      hint: t('formDesigner.expressionBuilder.logicalAllMatchHint'),
    },
    {
      name: t('formDesigner.expressionBuilder.logicalAnyMatch'),
      hint: t('formDesigner.expressionBuilder.logicalAnyMatchHint'),
    },
  ];
  return (
    <div className="space-y-3">
      <div>
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted">
          {t('formDesigner.expressionBuilder.operatorsComparison')}
        </p>
        <p className="mb-1 text-2xs text-muted">
          {t('formDesigner.expressionBuilder.operatorsComparisonHint')}
        </p>
        <ul className="space-y-1">
          {comparison.map((op) => (
            <li key={op}>
              <button
                type="button"
                onClick={() => onPick(op)}
                className="w-full rounded border border-border bg-surface-0 px-2 py-1 text-left hover:border-accent hover:bg-accent/5 focus:border-accent focus:bg-accent/5 focus:outline-hidden"
              >
                <p className="text-xs text-ink-0">
                  {t(`formDesigner.expressionEditor.ops.${op}`)}
                </p>
                <p className="text-2xs text-muted">
                  {t(`formDesigner.expressionBuilder.opHints.${op}`)}
                </p>
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted">
          {t('formDesigner.expressionBuilder.operatorsLogical')}
        </p>
        <p className="mb-1 text-2xs text-muted">
          {t('formDesigner.expressionBuilder.operatorsLogicalHint')}
        </p>
        <ul className="space-y-1">
          {logical.map((item) => (
            <li
              key={item.name}
              className="rounded border border-border bg-surface-0 px-2 py-1"
            >
              <p className="text-xs text-ink-0">{item.name}</p>
              <p className="text-2xs text-muted">{item.hint}</p>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** Functions reference panel: lists every BUILTIN the runtime
 *  evaluator supports. Pure reference -- click-to-insert into a
 *  calculate field's left-side Operand is a follow-up that needs the
 *  modal to grow a value-mode editor (Operand-shaped, not Expression-
 *  shaped). For visibleIf / constraint these are mainly informational
 *  context for the author. */
function FunctionsReferencePanel() {
  const t = useT();
  const groups: Array<{
    heading: string;
    fns: Array<{ sig: string; hintKey: string }>;
  }> = [
    {
      heading: t('formDesigner.expressionBuilder.fnGroups.dateTime'),
      fns: [
        { sig: 'today()', hintKey: 'today' },
        { sig: 'now()', hintKey: 'now' },
      ],
    },
    {
      heading: t('formDesigner.expressionBuilder.fnGroups.text'),
      fns: [
        { sig: 'len(text)', hintKey: 'len' },
        { sig: 'lower(text)', hintKey: 'lower' },
        { sig: 'upper(text)', hintKey: 'upper' },
        { sig: 'trim(text)', hintKey: 'trim' },
        { sig: 'contains(s, sub)', hintKey: 'contains' },
        { sig: 'starts_with(s, prefix)', hintKey: 'starts_with' },
        { sig: 'ends_with(s, suffix)', hintKey: 'ends_with' },
        { sig: 'substring(s, start, end?)', hintKey: 'substring' },
      ],
    },
    {
      heading: t('formDesigner.expressionBuilder.fnGroups.numeric'),
      fns: [
        { sig: 'sum(a, b, ...)', hintKey: 'sum' },
        { sig: 'abs(n)', hintKey: 'abs' },
        { sig: 'round(n, places?)', hintKey: 'round' },
        { sig: 'floor(n)', hintKey: 'floor' },
        { sig: 'ceil(n)', hintKey: 'ceil' },
        { sig: 'min_of(a, b, ...)', hintKey: 'min_of' },
        { sig: 'max_of(a, b, ...)', hintKey: 'max_of' },
      ],
    },
    {
      heading: t('formDesigner.expressionBuilder.fnGroups.selection'),
      fns: [
        { sig: 'count(field)', hintKey: 'count' },
        { sig: 'selected(field, value)', hintKey: 'selected' },
        { sig: 'coalesce(a, b, ...)', hintKey: 'coalesce' },
      ],
    },
  ];
  return (
    <div className="space-y-3">
      <p className="text-2xs text-muted">
        {t('formDesigner.expressionBuilder.functionsIntro')}
      </p>
      {groups.map((g) => (
        <div key={g.heading}>
          <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted">
            {g.heading}
          </p>
          <ul className="space-y-1">
            {g.fns.map((f) => (
              <li key={f.sig}>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== 'undefined' && navigator.clipboard) {
                      void navigator.clipboard.writeText(f.sig);
                    }
                  }}
                  className="w-full rounded border border-border bg-surface-0 px-2 py-1 text-left hover:border-accent hover:bg-accent/5 focus:border-accent focus:bg-accent/5 focus:outline-hidden"
                >
                  <p className="font-mono text-2xs text-ink-0">{f.sig}</p>
                  <p className="text-2xs text-muted">
                    {t(`formDesigner.expressionBuilder.fnHints.${f.hintKey}`)}
                  </p>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

// ---- Layer import dialog ----------------------------------------

interface LayerListItem {
  id: string;
  title: string;
}

function LayerImportDialog({
  onClose,
  onApply,
}: {
  onClose: () => void;
  onApply: (
    qs: Question[],
    layer: { id: string; title: string; layerKey?: string },
  ) => void;
}) {
  const t = useT();
  const [layers, setLayers] = useState<LayerListItem[] | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [pickedTitle, setPickedTitle] = useState<string | null>(null);
  const [schema, setSchema] = useState<LayerSchema | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch(
          '/api/portal/items?lite=1&type=data_layer',
        );
        if (!res.ok) throw new Error(`${res.status}`);
        const items = (await res.json()) as Array<{ id: string; title: string }>;
        setLayers(items);
      } catch (e) {
        setErr(
          e instanceof Error ? e.message : t('formDesigner.errors.loadLayers'),
        );
      }
    })();
  }, []);

  async function loadColumns(layerId: string, title: string) {
    setBusy(true);
    setErr(null);
    setSchema(null);
    try {
      const s = await fetchLayerSchema(layerId);
      setSchema(s);
      setPickedId(layerId);
      setPickedTitle(title);
    } catch (e) {
      setErr(
        e instanceof Error
          ? e.message
          : t('formDesigner.errors.loadLayerSchema'),
      );
    } finally {
      setBusy(false);
    }
  }

  function generate() {
    if (!schema || !pickedId || !pickedTitle) return;
    const qs: Question[] = [];
    qs.push(...questionsForColumns(schema.columns));
    if (schema.attachmentsEnabled) {
      // Top-level attachments live on the parent layer. The form's
      // linkedLayerId already addresses it, so the inner photo
      // question doesn't need a layerKey/layerItemId stamp.
      qs.push(buildAttachmentsGroup('photos', 'Photos', { kind: 'parent' }));
    }
    for (const rel of schema.related) {
      qs.push(buildRelatedGroup(rel));
    }
    // Name the sublayer the columns came from. Without it the form
    // kept the key of its own paired layer ("submissions"), which the
    // picked layer does not have, so column sync and every
    // submission mirror failed.
    onApply(qs, {
      id: pickedId,
      title: pickedTitle,
      ...(schema.layerKey !== undefined ? { layerKey: schema.layerKey } : {}),
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent size="md" className="p-0 shadow-raised">
        <DialogHeader className="px-4 py-3 pr-12">
          <DialogTitle className="text-sm font-semibold tracking-tight text-ink-0">
            {t('formDesigner.layerImport.title')}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t('formDesigner.layerImport.descriptionSr')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 px-4 py-3 text-sm">
          {err ? (
            <p className="rounded-md border border-danger/40 bg-danger/5 px-2 py-1 text-xs text-danger">
              {err}
            </p>
          ) : null}
          {!pickedId ? (
            <div>
              <p className="mb-2 text-xs text-muted">
                {t('formDesigner.layerImport.intro')}
              </p>
              {layers === null ? (
                <p className="text-xs text-muted">
                  {t('formDesigner.layerImport.loadingLayers')}
                </p>
              ) : layers.length === 0 ? (
                <p className="text-xs text-muted">
                  {t('formDesigner.layerImport.noLayers')}
                </p>
              ) : (
                <ul className="max-h-72 space-y-1 overflow-y-auto">
                  {layers.map((l) => (
                    <li key={l.id}>
                      <button
                        type="button"
                        onClick={() => void loadColumns(l.id, l.title)}
                        disabled={busy}
                        className="flex w-full items-center justify-between rounded-md border border-border bg-surface-1 px-3 py-2 text-left hover:bg-surface-2 disabled:opacity-50"
                      >
                        <span className="truncate">{l.title}</span>
                        <span className="text-2xs uppercase tracking-wide text-muted">
                          {t('formDesigner.layerImport.dataLayerBadge')}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <ImportPreview schema={schema} />
          )}
        </div>
        <DialogFooter className="px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2"
          >
            {t('common.cancel')}
          </button>
          {pickedId ? (
            <button
              type="button"
              onClick={generate}
              disabled={!schema}
              className="inline-flex h-8 items-center rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
            >
              {t('formDesigner.layerImport.generate')}
            </button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function humanise(name: string): string {
  return name
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/**
 * Preview the shape of the form we'll generate from a layer's
 * schema. Top-level columns are listed flat; related tables are
 * shown as collapsed groups; attachments-enabled flags get a
 * "+ Photos" line.
 */
function ImportPreview({ schema }: { schema: LayerSchema | null }) {
  const t = useT();
  if (!schema) {
    return (
      <p className="text-xs text-muted">
        {t('formDesigner.properties.loadingLayerSchema')}
      </p>
    );
  }
  const visibleCols = schema.columns.filter(
    (c) => !SKIP_PREFIX_RE.test(c.name) && !SKIP_EXACT.has(c.name.toLowerCase()),
  );
  const total =
    visibleCols.length +
    (schema.attachmentsEnabled ? 1 : 0) +
    schema.related.length;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        {t('formDesigner.layerImport.preview.willGenerate', { total })}
      </p>
      <div className="rounded border border-border bg-surface-2/40 p-2 text-xs">
        <p className="mb-1 text-2xs uppercase tracking-wide text-muted">
          {t('formDesigner.layerImport.preview.thisLayer')}
        </p>
        <ul className="space-y-0.5">
          {visibleCols.map((c) => (
            <li key={c.name} className="flex justify-between">
              <span className="font-mono text-ink-1">{c.name}</span>
              <span className="text-muted">{c.type}</span>
            </li>
          ))}
          {visibleCols.length === 0 ? (
            <li className="text-muted">
              {t('formDesigner.layerImport.preview.noEditableColumns')}
            </li>
          ) : null}
          {schema.attachmentsEnabled ? (
            <li className="mt-1 flex items-center justify-between border-t border-border/50 pt-1">
              <span className="text-ink-1">
                {t('formDesigner.layerImport.preview.photosLine')}
              </span>
              <span className="text-2xs uppercase tracking-wide text-accent">
                {t('formDesigner.canvas.repeatBadge')}
              </span>
            </li>
          ) : null}
        </ul>
      </div>
      {schema.related.length > 0 ? (
        <div className="space-y-2">
          <p className="text-2xs uppercase tracking-wide text-muted">
            {t('formDesigner.layerImport.preview.relatedTablesHeading')}
          </p>
          {schema.related.map((rel, i) => {
            const cols = rel.columns.filter(
              (c) =>
                !SKIP_PREFIX_RE.test(c.name) &&
                !SKIP_EXACT.has(c.name.toLowerCase()),
            );
            return (
              <div
                key={`${rel.layerKeyOrItemId}-${i}`}
                className="rounded border border-border bg-surface-2/40 p-2 text-xs"
              >
                <p className="mb-1 flex items-center justify-between">
                  <span className="font-medium text-ink-0">{rel.label}</span>
                  <span className="inline-flex rounded-full bg-accent/10 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-accent">
                    {t('formDesigner.canvas.repeatBadge')}
                  </span>
                </p>
                <ul className="space-y-0.5">
                  {cols.map((c) => (
                    <li key={c.name} className="flex justify-between">
                      <span className="font-mono text-ink-1">{c.name}</span>
                      <span className="text-muted">{c.type}</span>
                    </li>
                  ))}
                  {rel.attachmentsEnabled ? (
                    <li className="mt-1 flex items-center justify-between border-t border-border/50 pt-1">
                      <span className="text-ink-1">
                        {t('formDesigner.layerImport.preview.photosLine')}
                      </span>
                      <span className="text-2xs uppercase tracking-wide text-accent">
                        {t('formDesigner.canvas.repeatBadge')}
                      </span>
                    </li>
                  ) : null}
                </ul>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

// System / Esri-y columns the form designer treats as noise. The
// data_layer keeps them; the form just doesn't surface them as
// questions.
const SKIP_PREFIX_RE = /^_/;
const SKIP_EXACT = new Set([
  'global_id',
  'object_id',
  'objectid',
  'fid',
  'gid',
  'shape',
  'geom',
  'geometry',
  'parent_global_id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'edited_at',
  'edited_by',
]);

/**
 * Where a column lives in the data_layer hierarchy. Stamped on each
 * generated question's `bindTo` so the Field-mode runtime knows
 * which table to route a captured value into, and so the designer
 * can resolve link-status against the right column set.
 *
 *  - `parent`: top-level form columns. Routing falls back to the
 *    form's `linkedLayerId` / `linkedLayerKey`.
 *  - `sublayer`: a v3 child sublayer in the SAME data_layer item.
 *    The runtime addresses it by layerKey.
 *  - `item`: a separate data_layer item linked through a cross-item
 *    relationship. Addressed by layerItemId.
 */
type LayerContext =
  | { kind: 'parent' }
  | { kind: 'sublayer'; layerKey: string }
  | { kind: 'item'; layerItemId: string };

/** Build a BindTo for a column under a given layer context. */
function bindToForColumn(
  ctx: LayerContext,
  column: string,
): { layerKey?: string; layerItemId?: string; column: string } {
  if (ctx.kind === 'sublayer') return { layerKey: ctx.layerKey, column };
  if (ctx.kind === 'item') return { layerItemId: ctx.layerItemId, column };
  return { column };
}

/**
 * Convert a flat list of layer columns into questions, snapping each
 * to the most compatible question type. Stamps `bindTo` so the Field-
 * mode runtime can route values back to the right column on the right
 * table. The optional `ctx` qualifies the binding when the columns
 * belong to a related sublayer or cross-item relationship; without it
 * the questions bind to the form's top-level linked layer.
 */
function questionsForColumns(
  cols: LayerColumn[],
  ctx: LayerContext = { kind: 'parent' },
): Question[] {
  const qs: Question[] = [];
  for (const col of cols) {
    if (SKIP_PREFIX_RE.test(col.name)) continue;
    if (SKIP_EXACT.has(col.name.toLowerCase())) continue;
    const t = (col.type ?? '').toLowerCase();
    const id = col.name;
    const label = col.label ?? humanise(col.name);
    const required = col.nullable === false;
    const base = {
      id,
      label,
      required,
      bindTo: bindToForColumn(ctx, col.name),
    };

    // Domain-bound columns become a select-one regardless of
    // underlying type. Pick-list-backed columns also carry the
    // source `pickListItemId` so the question can refresh choices
    // later if the list changes. We default to dropdown appearance
    // because pick lists tend to be longer than 4-5 entries (radio
    // buttons would scroll).
    if (col.choices && col.choices.length > 0) {
      const q: Question = {
        ...base,
        type: 'select-one',
        appearance: 'dropdown',
        choices: col.choices,
      };
      if (col.pickListItemId) q.pickListId = col.pickListItemId;
      qs.push(q);
      continue;
    }

    if (/text|varchar|char|string/.test(t) || t === '') {
      qs.push({ ...base, type: 'text' });
    } else if (/int|smallint|bigint/.test(t)) {
      qs.push({ ...base, type: 'integer' });
    } else if (/numeric|float|double|real|decimal|number/.test(t)) {
      qs.push({ ...base, type: 'number' });
    } else if (/bool/.test(t)) {
      qs.push({ ...base, type: 'boolean' });
    } else if (t.includes('time') && t.includes('date')) {
      qs.push({ ...base, type: 'datetime' });
    } else if (t.includes('time')) {
      qs.push({ ...base, type: 'time' });
    } else if (t.includes('date')) {
      qs.push({ ...base, type: 'date' });
    } else if (/point/.test(t)) {
      qs.push({ ...base, type: 'geopoint', capture: 'auto' });
    } else if (/line/.test(t)) {
      qs.push({ ...base, type: 'geotrace' });
    } else if (/polygon/.test(t)) {
      qs.push({ ...base, type: 'geoshape' });
    } else {
      qs.push({ ...base, type: 'text' });
    }
  }
  return qs;
}

/**
 * Build a repeating group named for a related table. Each instance
 * captures one related row, so e.g. a "Nest" with related "Nest
 * Inspections" generates a "Nest Inspections" repeat group with
 * one question per inspection column. If the related layer has
 * attachments enabled, an inner "Attachments" repeat group is
 * appended so each inspection can carry photos.
 */
function buildRelatedGroup(rel: RelatedTable): Question {
  // The repeat group itself binds to the related TABLE (a sublayer
  // or a cross-item layer), not to a column. Each captured repeat
  // instance becomes one row in that table, so the right shape is
  // bindTo: { layerKey } or { layerItemId }, never { column }.
  const ctx: LayerContext = rel.sameItem
    ? { kind: 'sublayer', layerKey: rel.layerKeyOrItemId }
    : { kind: 'item', layerItemId: rel.layerKeyOrItemId };
  const inner = questionsForColumns(rel.columns, ctx);
  if (rel.attachmentsEnabled) {
    // Pass the related-table context through so the inner photo's
    // bindTo points at the right layer and the link-status check
    // can resolve attachmentsEnabled against the right table.
    inner.push(
      buildAttachmentsGroup(`${rel.layerKeyOrItemId}_photos`, 'Photos', ctx),
    );
  }
  const id = suggestQuestionId(rel.label || 'related');
  const groupBindTo: { layerKey?: string; layerItemId?: string } = rel.sameItem
    ? { layerKey: rel.layerKeyOrItemId }
    : { layerItemId: rel.layerKeyOrItemId };
  return {
    id,
    type: 'group',
    label: rel.label,
    repeat: { addLabel: `Add another ${rel.label}` },
    bindTo: groupBindTo,
    children: inner,
  };
}

/**
 * Build a repeating group dedicated to attachments. Phase 1 ships
 * one photo question per instance so a respondent can capture N
 * images; future iterations may add captions / files / etc.
 *
 * The inner photo question is stamped with the target layer's
 * context (layerKey for a v3 sublayer, layerItemId for a cross-item
 * relationship, neither for top-level / parent) so the link-status
 * check can find the layer at render time and confirm attachments
 * are enabled on it.
 */
function buildAttachmentsGroup(
  idHint: string,
  label: string,
  ctx: LayerContext = { kind: 'parent' },
): Question {
  const layerBinding =
    ctx.kind === 'sublayer'
      ? { layerKey: ctx.layerKey }
      : ctx.kind === 'item'
        ? { layerItemId: ctx.layerItemId }
        : null;
  const inner: Extract<Question, { type: 'photo' }> = {
    id: 'photo',
    type: 'photo',
    label: 'Photo',
    maxCount: 1,
  };
  if (layerBinding) inner.bindTo = layerBinding;
  const group: Extract<Question, { type: 'group' }> = {
    id: suggestQuestionId(idHint),
    type: 'group',
    label,
    repeat: { addLabel: 'Add another photo' },
    children: [inner],
  };
  if (layerBinding) group.bindTo = layerBinding;
  return group;
}

/**
 * Detect whether a group binds to an attachments-enabled layer.
 *
 * Detection is structural: the group has at least one media child
 * (photo / file / signature) AND its bindTo target -- a related
 * sublayer (layerKey), a cross-item layer (layerItemId), or the
 * parent (no layer addressing) -- is reported as attachmentsEnabled
 * by the resolved schema.
 *
 * The structural check (must have a media child) keeps the affordance
 * from firing on a generic group that happens to live on an
 * attachments-enabled layer. False positives are harmless (the hint is
 * only encouragement, not enforcement) but the noise would be
 * confusing.
 */
function isAttachmentGroup(
  q: Question,
  layerSchema: LayerSchema | null,
): boolean {
  if (q.type !== 'group') return false;
  if (!layerSchema) return false;
  const hasMediaChild = q.children.some(
    (c) =>
      c.type === 'photo' ||
      c.type === 'audio' ||
      c.type === 'video' ||
      c.type === 'sketch' ||
      c.type === 'file' ||
      c.type === 'signature',
  );
  if (!hasMediaChild) return false;
  if (q.bindTo?.layerKey) {
    return Boolean(
      layerSchema.related.find(
        (r) => r.layerKeyOrItemId === q.bindTo!.layerKey,
      )?.attachmentsEnabled,
    );
  }
  if (q.bindTo?.layerItemId) {
    return Boolean(
      layerSchema.related.find(
        (r) => r.layerKeyOrItemId === q.bindTo!.layerItemId,
      )?.attachmentsEnabled,
    );
  }
  return Boolean(layerSchema.attachmentsEnabled);
}

/**
 * True if `id` (or any of its ancestor groups) is an attachment group.
 * Used to enforce "no repeating groups inside attachment groups": the
 * data model can't represent attachment-of-attachment cleanly, so the
 * Properties panel hides the repeat toggle for groups in this position
 * and the drag-drop layer refuses to land an already-repeating group
 * here.
 *
 * Walks the tree from the root. Returns false if the id isn't found
 * (shouldn't happen for a real selected question, but be defensive).
 */
function hasAttachmentAncestor(
  form: FormSchema,
  id: QuestionId,
  layerSchema: LayerSchema | null,
): boolean {
  if (!layerSchema) return false;
  type Frame = { qs: Question[]; ancestorAttachment: boolean };
  const stack: Frame[] = [{ qs: form.questions, ancestorAttachment: false }];
  while (stack.length > 0) {
    const { qs, ancestorAttachment } = stack.pop()!;
    for (const q of qs) {
      if (q.id === id) return ancestorAttachment;
      if (q.type === 'group') {
        const nextAncestor =
          ancestorAttachment || isAttachmentGroup(q, layerSchema);
        stack.push({ qs: q.children, ancestorAttachment: nextAncestor });
      }
    }
  }
  return false;
}

/**
 * True if `q` is a repeating group, or contains one anywhere in its
 * descendants. Used by the move guard so that moving an outer non-
 * repeating wrapper that contains a repeating group still triggers
 * the attachment-subtree refusal.
 */
function groupContainsRepeat(q: Question): boolean {
  if (q.type !== 'group') return false;
  if (q.repeat) return true;
  for (const c of q.children) {
    if (groupContainsRepeat(c)) return true;
  }
  return false;
}

/**
 * True if dropping a question into `containerId`'s children would
 * land it inside an attachment group's subtree (or directly inside
 * one). `null` means the top-level form, which can't be inside any
 * group, so the answer is always false there.
 */
function containerIsInAttachmentSubtree(
  form: FormSchema,
  containerId: QuestionId | null,
  layerSchema: LayerSchema | null,
): boolean {
  if (containerId === null) return false;
  if (!layerSchema) return false;
  // Look up the container itself; it's "in the subtree" if it IS an
  // attachment group, or any of its ancestors is. Use the same walker
  // as hasAttachmentAncestor but compare inclusively.
  type Frame = { qs: Question[]; ancestorAttachment: boolean };
  const stack: Frame[] = [{ qs: form.questions, ancestorAttachment: false }];
  while (stack.length > 0) {
    const { qs, ancestorAttachment } = stack.pop()!;
    for (const q of qs) {
      if (q.type !== 'group') continue;
      const here = ancestorAttachment || isAttachmentGroup(q, layerSchema);
      if (q.id === containerId) return here;
      stack.push({ qs: q.children, ancestorAttachment: here });
    }
  }
  return false;
}

// ---- Link-status badge on each canvas row ----------------------

function LinkStatusBadge({ status }: { status: LinkStatus }) {
  const t = useT();
  if (status.kind === 'unbound') return null;
  if (status.kind === 'matched') {
    // Synthetic attachment match: surface "bound" with an attachment-
    // specific tooltip so users know the value goes to the layer's
    // attachment store rather than a regular column.
    const isAttachment = status.column.type === 'attachment';
    const tip = isAttachment
      ? t('formDesigner.properties.boundAttachments')
      : t('formDesigner.linkedLayer.boundColumn', {
          name: status.column.name,
          type: status.column.type,
        });
    return (
      <span
        title={tip}
        className="ml-1.5 inline-flex rounded-full bg-success/15 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-success"
      >
        {t('formDesigner.linkedLayer.boundBadge')}
      </span>
    );
  }
  if (status.kind === 'attachments-off') {
    return (
      <span
        title={t('formDesigner.linkedLayer.attachmentsOffTitle')}
        className="ml-1.5 inline-flex rounded-full bg-warn/15 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-warn"
      >
        {t('formDesigner.linkedLayer.attachmentsOffBadge')}
      </span>
    );
  }
  if (status.kind === 'will-add') {
    return (
      <span
        title={t('formDesigner.properties.newColumnTitle')}
        className="ml-1.5 inline-flex rounded-full bg-warn/15 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-warn"
      >
        {t('formDesigner.linkedLayer.newColumnBadge')}
      </span>
    );
  }
  return (
    <span
      title={t('formDesigner.linkedLayer.orphanedTitle', {
        column: status.column,
      })}
      className="ml-1.5 inline-flex rounded-full bg-danger/15 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-danger"
    >
      {t('formDesigner.linkedLayer.orphanedBadge')}
    </span>
  );
}

// ---- Linked-layer summary panel ---------------------------------

function LinkedLayerSummary({
  form,
  layerSchema,
  canEdit,
  onUnlinkLayer,
}: {
  form: FormSchema;
  layerSchema: LayerSchema | null;
  canEdit: boolean;
  onUnlinkLayer: () => void;
}) {
  const t = useT();
  const linkedTitle =
    typeof form.meta?.linkedLayerTitle === 'string'
      ? (form.meta.linkedLayerTitle as string)
      : t('formDesigner.linkedLayer.defaultTitle');
  // Tally per-question status so the user sees at a glance how the
  // form lines up against the layer's current schema. The status
  // walker resolves each question against the right column set
  // (parent layer or related table).
  let matched = 0;
  let willAdd = 0;
  let attachmentsOff = 0;
  for (const q of walkAll(form.questions)) {
    if (q.type === 'note' || q.type === 'page' || q.type === 'group') continue;
    const s = questionLinkStatus(q, layerSchema, true);
    if (s.kind === 'matched') matched += 1;
    else if (s.kind === 'will-add') willAdd += 1;
    else if (s.kind === 'attachments-off') attachmentsOff += 1;
  }
  // #333: count geo questions on the form. The first one wins for
  // the layer's geometryType promotion (#325) -- matches Survey123's
  // "first map question drives the layer" convention. We surface
  // the count here so a form with two geo questions doesn't quietly
  // ignore the second one.
  let geoCount = 0;
  for (const q of walkAll(form.questions)) {
    if (q.type === 'geopoint' || q.type === 'geotrace' || q.type === 'geoshape') {
      geoCount += 1;
    }
  }

  return (
    <div className="mb-3 rounded-md border border-accent/40 bg-accent/5 p-2 text-xs">
      <div className="mb-1 flex items-center gap-1.5">
        <Database className="h-3.5 w-3.5 text-accent" />
        <span className="font-medium text-ink-0">
          {t('formDesigner.properties.linkedTo')}
        </span>
        <span className="truncate text-ink-1">{linkedTitle}</span>
      </div>
      <p className="text-2xs text-muted">
        {layerSchema === null
          ? t('formDesigner.properties.loadingLayerSchema')
          : t('formDesigner.linkedLayer.tally', { matched, willAdd })}
      </p>
      <p className="mt-1 text-2xs text-muted">{t('formDesigner.linkedLayer.body')}</p>
      {/* #346: respondent isolation. Owners + admins see every
          submission; everyone else (including org-public viewers
          via this layer's direct shares) is filtered to rows they
          themselves submitted. The exception is when the paired
          layer's access level is set to public or org -- those tiers
          bypass row scoping by design. The form designer can't read
          the paired layer's access tier from here, so we phrase this
          as guidance + caveat. */}
      <p className="mt-1 text-2xs text-success">{t('formDesigner.linkedLayer.privacy')}</p>
      {attachmentsOff > 0 ? (
        <p role="alert" className="mt-1 text-2xs text-warn">
          {t('formDesigner.linkedLayer.attachmentsOffWarning', {
            count: attachmentsOff,
          })}
        </p>
      ) : null}
      {geoCount > 1 ? (
        <p className="mt-1 text-2xs text-warn">
          {t('formDesigner.linkedLayer.multiGeoWarning')}
        </p>
      ) : null}
      {canEdit ? (
        <button
          type="button"
          onClick={onUnlinkLayer}
          className="mt-2 inline-flex h-7 items-center gap-1 rounded-md border border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2"
        >
          {t('formDesigner.linkedLayer.unlink')}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Submission-notification settings (#190). Sits in the form-level
 * Properties panel. Lets the form author toggle owner-receipt off and
 * add extra recipient email addresses (the "Make + webhooks" niche
 * AGO + Survey123 force you into). The receipt itself is rendered
 * server-side from the form schema + response so all the toggle does
 * here is gate the email and edit the address list.
 */
function NotifySettings({
  form,
  canEdit,
  onUpdateForm,
}: {
  form: FormSchema;
  canEdit: boolean;
  onUpdateForm: (patch: Partial<FormSchema>) => void;
}) {
  const t = useT();
  const cfg = form.notify ?? {};
  const notifyOwner = cfg.notifyOwner !== false;
  // Stored as a string[] but edited in a single textarea so authors
  // can paste a list. We split on commas, semicolons, or newlines.
  const extras = Array.isArray(cfg.extraRecipients) ? cfg.extraRecipients : [];
  const [draft, setDraft] = useState<string>(extras.join('\n'));
  // Re-sync when the form is reloaded from disk.
  useEffect(() => {
    setDraft(extras.join('\n'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extras.join('|')]);

  const commit = (next: string) => {
    const list = next
      .split(/[\n,;]+/g)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const dedup = Array.from(new Set(list));
    // Always emit a `notify` object (possibly empty) to keep the patch
    // shape compatible with exactOptionalPropertyTypes. An empty object
    // is harmless server-side: notifyOwner defaults to true and
    // extraRecipients is treated as []. The shape doesn't bloat the
    // form data JSON appreciably.
    const built: { notifyOwner?: boolean; extraRecipients?: string[] } = {};
    if (!notifyOwner) built.notifyOwner = false;
    if (dedup.length > 0) built.extraRecipients = dedup;
    onUpdateForm({ notify: built });
  };

  return (
    <div className="mb-3 rounded-md border border-border bg-surface-1 p-2 text-xs">
      <p className="mb-1.5 text-2xs font-medium uppercase tracking-wide text-muted">
        {t('formDesigner.notify.heading')}
      </p>
      <label className="mb-2 flex items-start gap-2 text-xs text-ink-1">
        <input
          type="checkbox"
          checked={notifyOwner}
          disabled={!canEdit}
          onChange={(e) => {
            const next = e.target.checked;
            const built: { notifyOwner?: boolean; extraRecipients?: string[] } = {};
            if (!next) built.notifyOwner = false;
            if (extras.length > 0) built.extraRecipients = extras;
            onUpdateForm({ notify: built });
          }}
          className="mt-0.5"
        />
        <span>{t('formDesigner.properties.emailReceipt')}</span>
      </label>
      <Field
        label={t('formDesigner.notify.alsoEmail')}
        hint={t('formDesigner.properties.emailReceiptHint')}
      >
        <textarea
          rows={2}
          value={draft}
          disabled={!canEdit}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => commit(draft)}
          placeholder={t('formDesigner.properties.emailPlaceholder')}
          className={inputCls}
        />
      </Field>
    </div>
  );
}

function* walkAll(qs: Question[]): Iterable<Question> {
  for (const q of qs) {
    yield q;
    if (q.type === 'group') yield* walkAll(q.children);
  }
}

// ---- Linked-layer helpers ---------------------------------------

export interface LayerColumn {
  name: string;
  type: string;
  nullable?: boolean;
  /** Display label from the layer's FeatureField, when present. */
  label?: string;
  /**
   * Resolved domain choices when the field has a coded-value
   * constraint (inline `coded-value` or via a referenced pick list).
   * Pre-resolved by `fetchLayerSchema` so `questionsForColumns` can
   * stay sync. The form then renders this column as a single-choice
   * dropdown rather than a free-text input.
   */
  choices?: { value: string; label: string }[];
  /** When the choices came from a referenced pick_list, the source
   *  item id is preserved here so the generated select-one question
   *  can carry `pickListId` for round-trip / future refresh. */
  pickListItemId?: string;
}

/**
 * A related table the form should mirror as a repeating group.
 * Comes from one of three sources:
 *   - v3 child layer inside the SAME data_layer item (parent has
 *     `childLayerIds` referencing other sublayers).
 *   - Cross-item relationship registered on the parent item's
 *     `data.relationships`.
 *   - Cross-item relationship registered on the child item's
 *     `data.parentRelationship` -- detected when the form imports
 *     a parent that doesn't have its own `relationships` list yet.
 */
export interface RelatedTable {
  label: string;
  /** Column id stamped on each generated question's bindTo so the
   *  Field-mode runtime can route a repeat instance back to the
   *  related table. */
  layerKeyOrItemId: string;
  /** True when the relationship lives in the same data_layer item
   *  (a v3 sublayer). False when the related rows live in a
   *  separate item. */
  sameItem: boolean;
  columns: LayerColumn[];
  /** True when the related layer/table has attachments enabled.
   *  The generator nests an "Attachments" repeat group inside the
   *  related table's group with a single photo question. */
  attachmentsEnabled?: boolean;
}

export interface LayerSchema {
  /** Top-level columns (the parent's own attributes). */
  columns: LayerColumn[];
  /** Zero or more related tables to render as repeating groups. */
  related: RelatedTable[];
  /** Whether the parent layer itself has attachments enabled. The
   *  generator appends an "Attachments" repeat group at the top
   *  level when true. */
  attachmentsEnabled?: boolean;
  /** Id of the sublayer the columns came from (v3 layers). */
  layerKey?: string;
}

interface RawSublayer {
  id?: string;
  key?: string;
  name?: string;
  label?: string;
  geometryType?: string | null;
  fields?: RawFeatureField[];
  attachmentsEnabled?: boolean;
  childLayerIds?: string[];
  parentLayerId?: string;
  /** Column on this sublayer's table that holds the parent's
   *  global_id. Mirrors data_layer.ts's parentFkColumn so the
   *  designer's PATCH preserves it round-trip. */
  parentFkColumn?: string;
  /** #346: per-sublayer row-scope policy. The form mirror sets this
   *  to 'own-rows-only' on every form-paired sublayer so respondents
   *  with read access only see their own submissions; owners + admins
   *  bypass via SharingService.effectiveRowScope. Mirrors
   *  data_layer.ts's editingPolicy so the designer's PATCH preserves
   *  it round-trip. */
  editingPolicy?: 'all-rows' | 'own-rows-only';
  /** Legacy shape: schema.columns pre-v3. Tolerated for safety. */
  schema?: { columns?: LayerColumn[] };
}

interface RawDataLayerItem {
  id: string;
  title: string;
  updatedAt?: string;
  tags?: string[];
  data?: {
    version?: number;
    layers?: RawSublayer[];
    fields?: RawFeatureField[];
    schema?: { columns?: LayerColumn[] };
    relationships?: Array<{
      id: string;
      label: string;
      relatedItemId: string;
      fkColumn: string;
    }>;
  };
}

function fieldsToColumns(fields: RawFeatureField[] | undefined): LayerColumn[] {
  if (!fields) return [];
  return fields.map((f) => {
    const col: LayerColumn = {
      name: f.name,
      type: f.type ?? 'string',
    };
    if (f.label !== undefined) col.label = f.label;
    if (f.nullable !== undefined) col.nullable = f.nullable;
    // Inline coded-value domain: snap directly to choices. The
    // form-schema's Choice.value is a string, so number codes are
    // stringified at this boundary.
    if (f.domain && f.domain.type === 'coded-value') {
      col.choices = f.domain.values.map((v) => ({
        value: String(v.code),
        label: v.label,
      }));
    }
    // Coded-value-ref: just stash the id; fetchLayerSchema resolves
    // the entries by fetching the pick_list item.
    if (f.domain && f.domain.type === 'coded-value-ref') {
      col.pickListItemId = f.domain.pickListItemId;
    }
    return col;
  });
}

/** Pick the columns out of a v3 sublayer in any reasonable shape:
 *  v3 `fields[]`, legacy `schema.columns[]`, or empty. */
function sublayerColumns(layer: RawSublayer): LayerColumn[] {
  if (layer.fields && layer.fields.length > 0) {
    return fieldsToColumns(layer.fields);
  }
  return layer.schema?.columns ?? [];
}

async function fetchItem(id: string): Promise<RawDataLayerItem | null> {
  try {
    return await fetchItemOrThrow(id);
  } catch {
    return null;
  }
}

/** Like fetchItem, but a failed load is an error, not "no item". */
async function fetchItemOrThrow(id: string): Promise<RawDataLayerItem> {
  const res = await fetch(`/api/portal/items/${encodeURIComponent(id)}`);
  if (!res.ok) {
    throw new Error(await parseApiError(res, `Layer could not be loaded (${res.status}).`));
  }
  return (await res.json()) as RawDataLayerItem;
}

/**
 * Full schema fetch for a data_layer: parent columns plus any
 * related tables (same-item child layers and cross-item
 * relationships). Used by the import dialog to generate questions
 * that mirror the layer's structure -- a repeating group per
 * related table -- and by the canvas to compute per-question link
 * status.
 *
 * Tolerant of v1, v2, v3 layouts and legacy shapes.
 *
 * Throws when the layer cannot be loaded, or when `layerKey` names a
 * sublayer the layer does not have. Both used to come back as an
 * empty or a different sublayer, which showed every question as a
 * new column, or as bound to columns it would never be written to.
 * `layerKey` in the result is the sublayer the columns came from.
 */
export async function fetchLayerSchema(
  layerId: string,
  layerKey?: string,
): Promise<LayerSchema> {
  const item = await fetchItemOrThrow(layerId);
  const data = item.data ?? {};

  // Identify the picked sublayer in v3, or the synthetic single-
  // layer in v1/v2.
  const layers = data.layers ?? [];
  let picked: RawSublayer | null = null;
  if (layers.length > 0) {
    if (layerKey) {
      picked =
        layers.find((l) => l.key === layerKey || l.id === layerKey) ?? null;
      if (!picked) {
        throw new Error(`Linked layer has no sublayer "${layerKey}".`);
      }
    } else {
      picked = layers[0] ?? null;
    }
  }

  // fieldsToColumns always returns an array, so test its length
  // before falling back to the legacy schema.columns shape.
  const v2Columns = fieldsToColumns(data.fields);
  const columns: LayerColumn[] = picked
    ? sublayerColumns(picked)
    : v2Columns.length > 0
      ? v2Columns
      : data.schema?.columns ?? [];

  const related: RelatedTable[] = [];

  // Same-item v3 child layers: a layer that lists other layer ids in
  // `childLayerIds`, OR layers that name `picked` as their `parentLayerId`.
  if (picked) {
    const childIds = new Set(picked.childLayerIds ?? []);
    for (const l of layers) {
      const isChildById = l.id !== undefined && childIds.has(l.id);
      const isChildByParent =
        l.parentLayerId !== undefined && l.parentLayerId === picked.id;
      if ((isChildById || isChildByParent) && l !== picked) {
        related.push({
          label: l.label ?? l.name ?? l.id ?? 'Related table',
          layerKeyOrItemId: l.key ?? l.id ?? '',
          sameItem: true,
          columns: sublayerColumns(l),
          attachmentsEnabled: l.attachmentsEnabled !== false,
        });
      }
    }
  }

  // Cross-item relationships registered on the parent.
  for (const rel of data.relationships ?? []) {
    const child = await fetchItem(rel.relatedItemId);
    if (!child) continue;
    const childLayer = child.data?.layers?.[0];
    const cols = childLayer
      ? sublayerColumns(childLayer)
      : fieldsToColumns(child.data?.fields);
    related.push({
      label: rel.label ?? child.title ?? 'Related table',
      layerKeyOrItemId: rel.relatedItemId,
      sameItem: false,
      columns: cols,
      attachmentsEnabled: childLayer ? childLayer.attachmentsEnabled !== false : false,
    });
  }

  // Resolve every pick_list reference across parent + related table
  // columns in parallel. Once we have the entries we patch them onto
  // the column.choices in place; questionsForColumns is sync and
  // can then snap-bind to a select-one with real choices.
  await resolvePickListChoices([
    ...columns,
    ...related.flatMap((r) => r.columns),
  ]);

  const pickedKey = picked?.key ?? picked?.id;
  return {
    columns,
    related,
    attachmentsEnabled: picked ? picked.attachmentsEnabled !== false : false,
    ...(pickedKey !== undefined ? { layerKey: pickedKey } : {}),
  };
}

/**
 * Path-1 schema sync (#293 / #281d): on form designer save, add a
 * typed column to the linked layer for every question whose type
 * maps cleanly to a FeatureField. Additive: never renames or drops
 * a column, and only widens one (see mergeQuestionFields).
 * Idempotent: re-running with no new questions is a no-op.
 *
 * Question types that do NOT map to typed columns (matrix,
 * attachments, identity composites, geometry-specific, layout-only) are left in the form's `properties` JSONB
 * column on the data_layer. Per-attachment-table refactor lives in
 * #292; richer multi-choice / repeating data lives in #281b's
 * full mutation API.
 */
async function syncPairedLayerColumns(
  layerItemId: string,
  layerKey: string,
  questions: Question[],
): Promise<void> {
  const item = await fetchItemOrThrow(layerItemId);
  const data = item.data ?? {};
  const layers = Array.isArray(data.layers) ? data.layers : [];
  const subIdx = layers.findIndex(
    (l) => l.key === layerKey || l.id === layerKey,
  );
  if (subIdx < 0) {
    throw new Error(
      `Linked layer has no sublayer "${layerKey}" to sync columns into.`,
    );
  }
  const sub = layers[subIdx]!;
  const existing = (sub.fields ?? []) as RawFeatureField[];
  // The form's own paired layer was made for it. A layer the author
  // linked through "Start from a data layer" is someone's existing
  // data: columns are added to it, but its row policy is left alone
  // and no new related tables are created in it.
  const isPairedLayer = (item.tags ?? []).includes('form-paired');

  // Walk top-level questions plus non-repeat group children. Repeat
  // groups are NOT traversed for parent-layer columns; they get their
  // own related sublayer (#326 -- handled below).
  const candidates: RawFeatureField[] = [];
  function walk(qs: Question[]) {
    for (const q of qs) {
      if (q.type === 'group') {
        if (!q.repeat) walk(q.children);
        continue;
      }
      const field = questionToFeatureField(q);
      if (field) candidates.push(field);
    }
  }
  walk(questions);

  // #325: promote the sublayer's geometryType when the form has a
  // geo question and the layer is still attribute-only. The paired
  // data_layer is created with geometryType=null at form-create time
  // (#283) so the question wasn't present yet; this is the moment
  // it becomes spatial. Only applies when CURRENT geometryType is
  // null -- we never downgrade or change an existing geometryType
  // here, that's a destructive op handled elsewhere. First geo
  // question on a top-level / non-repeat-group walk wins.
  let nextGeometryType: 'point' | 'line' | 'polygon' | null | undefined;
  if (sub.geometryType === null || sub.geometryType === undefined) {
    function findFirstGeoType(
      qs: Question[],
    ): 'point' | 'line' | 'polygon' | null {
      for (const q of qs) {
        if (q.type === 'group') {
          if (!q.repeat) {
            const inner = findFirstGeoType(q.children);
            if (inner) return inner;
          }
          continue;
        }
        if (q.type === 'geopoint') return 'point';
        if (q.type === 'geotrace') return 'line';
        if (q.type === 'geoshape') return 'polygon';
      }
      return null;
    }
    const found = findFirstGeoType(questions);
    if (found) nextGeometryType = found;
  }

  // #326: compute related sublayers for top-level repeat groups.
  // Each repeat group whose children include at least one column-
  // mapped question gets its own sublayer in the paired data_layer,
  // FK'd back to the parent submission's _global_id via the typed
  // `parent_submission_id` field. Per-instance child rows then
  // insert into that sublayer at submit time (forms.service.ts).
  //
  // Skipped:
  //   - attachment-only repeat groups (every child is photo / file /
  //     audio / video / sketch / signature). Those write into the
  //     v3 feature_attachment table per #292 and don't need a
  //     parallel related sublayer to hold "no columns".
  //   - groups with no column-mapped children (every child got
  //     filtered out by questionToFeatureField). Same reasoning.
  //
  // Results in `desiredRelated`: a map of layerId -> desired field
  // list. Below, we merge each desired layer into the existing
  // layers array (additive: new layers added, existing related
  // sublayers gain new fields, never lose any).
  type DesiredRelated = {
    id: string;
    label: string;
    fields: RawFeatureField[];
    geometryType: 'point' | 'line' | 'polygon' | null;
  };
  const desiredRelated: DesiredRelated[] = [];
  for (const q of isPairedLayer ? questions : []) {
    if (q.type !== 'group' || !q.repeat) continue;
    const children = (q.children ?? []) as Question[];
    if (children.length === 0) continue;
    const childFields: RawFeatureField[] = [];
    function walkChildren(qs: Question[]) {
      for (const c of qs) {
        if (c.type === 'group') {
          if (!c.repeat) walkChildren(c.children);
          // Repeat-inside-repeat is blocked by the designer itself;
          // if it slipped through anyway we don't model it as
          // its own grandchild sublayer here -- one level deep
          // covers every form the designer can build today.
          continue;
        }
        const field = questionToFeatureField(c);
        if (field) childFields.push(field);
      }
    }
    walkChildren(children);
    if (childFields.length === 0) continue;
    // #336: per-instance geometry. If the repeat group has a child
    // geo question, the related sublayer becomes spatial so each
    // instance's geo answer can land in a real geom column. Same
    // first-wins-promotion semantics as the parent (#325). One
    // level deep -- nested non-repeat groups walk through, repeat-
    // inside-repeat is blocked by the designer.
    function findGeoInChildren(
      qs: Question[],
    ): 'point' | 'line' | 'polygon' | null {
      for (const c of qs) {
        if (c.type === 'group') {
          if (!c.repeat) {
            const inner = findGeoInChildren(c.children);
            if (inner) return inner;
          }
          continue;
        }
        if (c.type === 'geopoint') return 'point';
        if (c.type === 'geotrace') return 'line';
        if (c.type === 'geoshape') return 'polygon';
      }
      return null;
    }
    const geoType = findGeoInChildren(children);
    // FK back to the parent submission. We ride the field-name
    // contract instead of parentFkColumn so the existing
    // getTypedFields path populates it from properties on insert
    // without a new code branch in v3-features.
    const fkField: RawFeatureField = {
      name: 'parent_submission_id',
      type: 'string',
      label: 'Parent submission',
    };
    desiredRelated.push({
      id: q.id,
      label: q.label || q.id,
      fields: [fkField, ...childFields],
      geometryType: geoType,
    });
  }

  const parentFields = mergeQuestionFields(existing, candidates);
  const toAdd = parentFields.added;

  // Build the next layers list by:
  //   1. Patching the parent submissions sublayer (toAdd + geo promotion)
  //   2. For each desiredRelated, either creating a new sublayer or
  //      additively merging fields into an existing one.
  //   3. Preserving every other sublayer untouched.
  const nextLayers = [...layers] as RawSublayer[];
  // #346: respondent isolation. Every form-paired sublayer (parent +
  // related) is forced to editingPolicy='own-rows-only' so a
  // respondent who has read access on the paired data_layer (via
  // direct share, public link, or a future field-catalog mount) sees
  // ONLY their own submissions. Owners and admins bypass this in
  // SharingService.effectiveRowScope, so the form manager still sees
  // every response. Existing paired layers without this policy get
  // upgraded on the next form save -- idempotent.
  const RESPONDENT_ROW_POLICY = 'own-rows-only';
  // (1) parent
  const parentNeedsPolicy =
    isPairedLayer &&
    nextLayers[subIdx]!.editingPolicy !== RESPONDENT_ROW_POLICY;
  const parentMerged: RawSublayer = {
    ...nextLayers[subIdx]!,
    fields: parentFields.fields,
    ...(nextGeometryType !== undefined
      ? { geometryType: nextGeometryType }
      : {}),
    ...(parentNeedsPolicy ? { editingPolicy: RESPONDENT_ROW_POLICY } : {}),
  };
  nextLayers[subIdx] = parentMerged;
  // (2) related
  let relatedAdds = 0;
  // #344: collect every related sublayer's id (whether newly added
  // or already present) so we can update the parent submissions
  // sublayer's `childLayerIds` array in step (3).
  const knownChildIds = new Set<string>();
  for (const dr of desiredRelated) {
    const idx = nextLayers.findIndex(
      (l) => l.id === dr.id || l.key === dr.id,
    );
    if (idx < 0) {
      nextLayers.push({
        id: dr.id,
        name: dr.id,
        label: dr.label,
        geometryType: dr.geometryType,
        fields: dr.fields,
        // #344: surface the parent/child relationship in the
        // sublayer schema so the data_layer detail page's
        // "Related to" picker knows this is a child of submissions
        // and the FK column. Without these the sublayer renders as
        // "(standalone table)" and downstream consumers can't tell
        // the rows belong to a parent submission.
        parentLayerId: layerKey,
        parentFkColumn: 'parent_submission_id',
        // #346: same respondent-isolation policy as the parent.
        editingPolicy: RESPONDENT_ROW_POLICY,
      });
      relatedAdds += 1;
      knownChildIds.add(dr.id);
    } else {
      const cur = nextLayers[idx]!;
      const existRel = (cur.fields ?? []) as RawFeatureField[];
      const relFields = mergeQuestionFields(existRel, dr.fields);
      // #336 promotion: if the related sublayer is currently
      // non-spatial and the form has gained a per-instance geo
      // question, flip geometryType. Never downgrade an existing
      // geometryType for the same reason as the parent (#325):
      // that's a destructive op handled elsewhere.
      const wantPromote =
        (cur.geometryType === null || cur.geometryType === undefined) &&
        dr.geometryType !== null;
      // #344: backfill parentLayerId / parentFkColumn on
      // sublayers that were created by older versions of the
      // designer before this metadata was emitted. Idempotent: a
      // re-save lights up the relationship picker on the data_layer
      // detail page for previously-orphaned sublayers without
      // needing a manual edit.
      const wantRelMeta =
        cur.parentLayerId !== layerKey ||
        cur.parentFkColumn !== 'parent_submission_id';
      // #346: backfill the respondent-isolation policy on related
      // sublayers that were created before the rule existed. Same
      // idempotency guarantee as the parent: a re-save lights it up
      // without changing semantics for already-policy'd layers.
      const wantPolicy = cur.editingPolicy !== RESPONDENT_ROW_POLICY;
      if (
        relFields.changed ||
        wantPromote ||
        wantRelMeta ||
        wantPolicy
      ) {
        nextLayers[idx] = {
          ...cur,
          fields: relFields.fields,
          ...(wantPromote ? { geometryType: dr.geometryType } : {}),
          ...(wantRelMeta
            ? {
                parentLayerId: layerKey,
                parentFkColumn: 'parent_submission_id',
              }
            : {}),
          ...(wantPolicy ? { editingPolicy: RESPONDENT_ROW_POLICY } : {}),
        };
        relatedAdds += 1;
      }
      knownChildIds.add(dr.id);
    }
  }

  // (3) parent's childLayerIds: union of existing + every related
  // sublayer we just touched. Never shrinks (a related sublayer
  // that's been removed from the form schema by hand is left in
  // place; the existing v3 reconcile path drops the table when
  // the sublayer disappears from `layers`, but the metadata
  // pointer is harmless either way and not our place to prune).
  const parentIdx = subIdx;
  const parentCur = nextLayers[parentIdx]!;
  const existingChildren = Array.isArray(parentCur.childLayerIds)
    ? parentCur.childLayerIds
    : [];
  const mergedChildren = Array.from(
    new Set([...existingChildren, ...knownChildIds]),
  );
  if (mergedChildren.length !== existingChildren.length) {
    nextLayers[parentIdx] = {
      ...parentCur,
      childLayerIds: mergedChildren,
    } as RawSublayer;
    relatedAdds += 1;
  }

  // Defensive log so an author can open devtools and see what the
  // form save thinks is happening to the paired layer (#329 follow-up).
  // eslint-disable-next-line no-console
  console.info('[gratisgis] syncPairedLayerColumns', {
    layerItemId,
    layerKey,
    currentGeometryType: sub.geometryType ?? null,
    nextGeometryType: nextGeometryType ?? null,
    toAddCount: toAdd.length,
    toAddNames: toAdd.map((f) => f.name),
    relatedDesired: desiredRelated.map((r) => r.id),
    relatedAdds,
  });

  // Skip the PATCH entirely when nothing actually changed. Note:
  // parentNeedsPolicy is folded in here so a form save on a paired
  // layer that's only missing #346's editingPolicy still lands the
  // policy backfill -- without this, an unchanged-schema save would
  // short-circuit and the layer would stay leaky.
  if (
    !parentFields.changed &&
    nextGeometryType === undefined &&
    relatedAdds === 0 &&
    !parentNeedsPolicy
  ) {
    return;
  }

  const nextData = { ...data, layers: nextLayers };
  // Guarded by the version just read, so a schema edit saved on the
  // layer between that read and this write is not erased by it.
  const res = await fetch(`/api/portal/items/${layerItemId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(withExpectedUpdatedAt({ data: nextData }, item.updatedAt)),
  });
  if (isStaleItemSave(res)) {
    throw new Error('The linked layer changed while its columns were being added. Save the form again to retry.');
  }
  if (!res.ok) {
    // Read the body once. It used to be read for this log line and
    // again for the error, and the second read always came back empty,
    // so the validator's sentence never reached the author.
    const message = await parseApiError(res, 'Layer schema patch failed');
    // eslint-disable-next-line no-console
    console.info('[gratisgis] syncPairedLayerColumns PATCH', res.status, message);
    throw new Error(message);
  }
  // eslint-disable-next-line no-console
  console.info('[gratisgis] syncPairedLayerColumns PATCH', res.status, 'ok');
}

/**
 * For every column with a `pickListItemId` set but no `choices` yet,
 * fetch the referenced pick_list item once (deduped) and copy its
 * entries onto the column. Failure is silent: if a pick list 404s
 * or the user can't see it, the column simply falls through to its
 * type-based default question (text, number, etc).
 */
async function resolvePickListChoices(cols: LayerColumn[]): Promise<void> {
  const ids = new Set<string>();
  for (const c of cols) {
    if (c.pickListItemId && !c.choices) ids.add(c.pickListItemId);
  }
  if (ids.size === 0) return;

  const cache = new Map<string, { value: string; label: string }[]>();
  await Promise.all(
    Array.from(ids).map(async (id) => {
      try {
        const res = await fetch(`/api/portal/items/${id}`);
        if (!res.ok) return;
        const item = (await res.json()) as {
          data?: { entries?: Array<{ code?: unknown; label?: unknown }> };
        };
        const entries = item.data?.entries ?? [];
        const choices = entries
          .map((e) => ({
            value: String(e.code ?? ''),
            label: typeof e.label === 'string' ? e.label : String(e.code ?? ''),
          }))
          .filter((c) => c.value !== '');
        cache.set(id, choices);
      } catch {
        // Network / parse failure -- leave choices unset.
      }
    }),
  );

  for (const c of cols) {
    if (c.pickListItemId && !c.choices) {
      const resolved = cache.get(c.pickListItemId);
      if (resolved && resolved.length > 0) c.choices = resolved;
    }
  }
}

/**
 * Back-compat shim: the canvas only needs the parent columns to
 * compute per-question link status; the import path uses the full
 * schema. Kept as a thin wrapper so old call sites don't break.
 */
export async function fetchLayerColumns(
  layerId: string,
  layerKey?: string,
): Promise<LayerColumn[]> {
  const s = await fetchLayerSchema(layerId, layerKey);
  return s.columns;
}

/** Strip every question's bindTo. Called when the user unlinks a
 *  form from its layer so the questions don't carry stale bindings. */
export function stripBindings(qs: Question[]): Question[] {
  return qs.map((q) => {
    const next: Question = { ...q };
    delete next.bindTo;
    if (next.type === 'group') {
      next.children = stripBindings(next.children);
    }
    return next;
  });
}

export type LinkStatus =
  | { kind: 'matched'; column: LayerColumn }
  | { kind: 'will-add' } // bindTo set but column not on layer; safe additive on save
  | { kind: 'orphaned'; column: string } // bindTo column was removed from layer
  | { kind: 'attachments-off' } // photo/file question on a layer with attachments off
  | { kind: 'unbound' }; // form not linked OR question has no bindTo

/**
 * Compute per-question status against the linked layer's columns.
 * The designer uses this to render badges on each question card and
 * a summary in the form-level properties panel.
 */
export function questionLinkStatus(
  q: Question,
  schema: LayerSchema | null,
  isLinked: boolean,
): LinkStatus {
  if (!isLinked || schema === null) return { kind: 'unbound' };
  // Pure-display + structural types don't bind to a column; group
  // status is implied by its children, and we render a separate
  // "REPEAT" tag for repeating groups elsewhere.
  if (q.type === 'note' || q.type === 'page' || q.type === 'group') {
    return { kind: 'unbound' };
  }

  // Resolve which column set this question targets:
  //   - bindTo.layerKey points at a v3 same-item sublayer
  //   - bindTo.layerItemId points at a separate data_layer item
  //   - otherwise: the parent's columns
  let cols: LayerColumn[] | null = null;
  let attachmentsEnabled = false;
  let targetKnown = false;
  if (q.bindTo?.layerKey) {
    const rel = schema.related.find(
      (r) => r.layerKeyOrItemId === q.bindTo!.layerKey,
    );
    cols = rel?.columns ?? null;
    attachmentsEnabled = Boolean(rel?.attachmentsEnabled);
    targetKnown = rel !== undefined;
  } else if (q.bindTo?.layerItemId) {
    const rel = schema.related.find(
      (r) => r.layerKeyOrItemId === q.bindTo!.layerItemId,
    );
    cols = rel?.columns ?? null;
    attachmentsEnabled = Boolean(rel?.attachmentsEnabled);
    targetKnown = rel !== undefined;
  } else {
    cols = schema.columns;
    attachmentsEnabled = Boolean(schema.attachmentsEnabled);
    targetKnown = true;
  }

  // Attachment-bearing question types (photo / audio / video /
  // signature / file) don't bind to a regular column. They bind to
  // the layer's attachments capability, which we surface with a
  // synthetic column so the existing "matched" UI works without a
  // new status.
  if (
    (q.type === 'photo' ||
      q.type === 'audio' ||
      q.type === 'video' ||
      q.type === 'sketch' ||
      q.type === 'signature' ||
      q.type === 'file') &&
    attachmentsEnabled &&
    !q.bindTo?.column
  ) {
    return {
      kind: 'matched',
      column: { name: 'attachment', type: 'attachment' },
    };
  }

  // A photo or file question whose layer has attachments switched
  // off: the answer stays on the submission but is not added to the
  // layer's attachments. Say so instead of offering a new column.
  if (
    targetKnown &&
    !attachmentsEnabled &&
    (q.type === 'photo' ||
      q.type === 'audio' ||
      q.type === 'video' ||
      q.type === 'sketch' ||
      q.type === 'signature' ||
      q.type === 'file') &&
    !q.bindTo?.column
  ) {
    return { kind: 'attachments-off' };
  }

  if (cols === null) {
    // Question is tagged for a related table the schema doesn't know
    // about (the relationship was removed, or the layer changed).
    return { kind: 'orphaned', column: q.bindTo?.column ?? q.id };
  }

  const colName = q.bindTo?.column ?? q.id;
  const match = cols.find((c) => c.name === colName);
  if (match) return { kind: 'matched', column: match };
  if (q.bindTo?.column) {
    // Explicit binding to a column the target table doesn't have.
    // Could be either "we'll add it on save" (the user just made the
    // question) or "the layer dropped that column" (orphaned). We
    // can't tell the two apart from schema alone, so we surface
    // "will-add" by default and rely on the layer's column-history
    // to flag orphaned bindings in Phase 1b.
    return { kind: 'will-add' };
  }
  // No bindTo + no column match. The form would extend the layer
  // additively with the question's id as the new column name.
  return { kind: 'will-add' };
}
