// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * XLSForm / Survey123 import (#103).
 *
 * Translates a parsed XLSForm workbook into a GratisGIS FormSchema.
 * The input shape is what SheetJS's `XLSX.utils.sheet_to_json`
 * produces -- an array of plain objects keyed by header row text --
 * so this module is pure: the caller does the binary parse, we do
 * the schema translation.  Keeping it side-effect-free lets the
 * same translator run client-side (form designer's Import button)
 * AND server-side (eg a bulk-import endpoint later) without forking.
 *
 * What we translate today
 * -----------------------
 * Question types: the common XLSForm primitives (text, integer,
 * decimal, date/time/datetime, geopoint/trace/shape, image/audio/
 * video/file, barcode, note, acknowledge, calculate, hidden,
 * range, rank, select_one, select_multiple) map to GratisGIS
 * question types one-to-one or one-to-many (multiline text and
 * dropdowns are appearance-driven in XLSForm, dedicated types
 * here).  begin_group / end_group becomes a group container;
 * begin_repeat / end_repeat becomes a group with repeat=true.
 *
 * Choices: lists are looked up by `type` suffix (`select_one yes_no`
 * picks up `list_name=yes_no`) and converted to {value,label}.
 *
 * Labels, hints, defaults, required, read_only: passed through.
 *
 * Logic
 * -----
 * `relevant`, `constraint`, `calculation`, expression-style `required` and
 * `read_only`, and (when `narrowLists` is on) `choice_filter` become real
 * form logic through `xpath-translate.ts`, which translates only shapes
 * proven equal to a reference XPath evaluator. Everything else is kept as
 * raw text on `meta.xlsform` AND listed in `ImportResult.logic` with the
 * reason and what the form does instead, so nothing is dropped silently.
 *
 * Multi-language label::* columns: we take the bare `label` column,
 * falling back to the first `label::*` if `label` is missing.  A
 * v2 can promote one of the languages to primary.
 *
 * Settings sheet: form_title becomes the schema title; everything
 * else is dropped today.
 *
 * Unrecognized rows produce a warning rather than failing the
 * whole import, so a survey with 95% supported questions still
 * lands and the author can fix the rest by hand.
 */

import { translateBoolean, translateCalculation, translateChoiceFilter, type TranslateEnv } from './xpath-translate';
import {
  CURRENT_FORM_SCHEMA_VERSION,
  defaultQuestion,
  type Choice,
  type FormSchema,
  type Question,
  type QuestionType,
} from './index';

/** Single row of the XLSForm `survey` sheet. */
export interface XlsFormSurveyRow {
  type?: string;
  name?: string;
  label?: string;
  hint?: string;
  required?: string;
  relevant?: string;
  constraint?: string;
  constraint_message?: string;
  calculation?: string;
  appearance?: string;
  default?: string;
  read_only?: string;
  readonly?: string;
  choice_filter?: string;
  parameters?: string;
  bind?: string;
  // Allow any other column -- we ignore unknowns.  label::English (en)
  // and similar variants come through as keys we pick up by prefix.
  [k: string]: unknown;
}

/** Single row of the XLSForm `choices` sheet. */
export interface XlsFormChoicesRow {
  list_name?: string;
  name?: string;
  label?: string;
  [k: string]: unknown;
}

/** Single row of the XLSForm `settings` sheet. */
export interface XlsFormSettingsRow {
  form_title?: string;
  form_id?: string;
  version?: string;
  instance_name?: string;
  default_language?: string;
  [k: string]: unknown;
}

export interface XlsFormWorkbook {
  survey: XlsFormSurveyRow[];
  choices: XlsFormChoicesRow[];
  settings: XlsFormSettingsRow[];
  /** The `external_choices` sheet (select_one_external): same shape as `choices`. */
  external_choices?: XlsFormChoicesRow[];
}

/** One piece of survey logic and what became of it. */
export interface XlsFormLogicItem {
  /** Spreadsheet row of the question (header is row 1). */
  row: number;
  questionId: string;
  label: string;
  column: 'relevant' | 'constraint' | 'calculation' | 'required' | 'read_only' | 'choice_filter' | 'repeat_count' | 'trigger';
  /** The text as written in the spreadsheet. */
  original: string;
  /** carried: now working form logic. not-carried: kept as text only. */
  status: 'carried' | 'not-carried';
  /** Why it was not carried. */
  reason?: string;
  /** What the form does instead. */
  effect?: string;
}

export interface ImportResult {
  schema: FormSchema;
  warnings: string[];
  /** Every logic column that had content, carried or not. */
  logic: XlsFormLogicItem[];
}

export interface ImportOptions {
  itemId: string;
  /**
   * Carry `choice_filter` over as a narrowed list. Off until web, Android and
   * iPhone can all fill one; a form with a narrowed list is refused by every
   * client until then.
   */
  narrowLists?: boolean;
}

/**
 * Convert a parsed XLSForm workbook into a GratisGIS FormSchema.
 * The caller is responsible for parsing the .xlsx binary into the
 * row arrays (typically via SheetJS).  Returns the translated
 * schema plus a list of human-readable warnings for anything that
 * didn't round-trip cleanly.
 */
export function importXlsForm(
  workbook: XlsFormWorkbook,
  opts: ImportOptions,
): ImportResult {
  const warnings: string[] = [];

  // ------ Settings ------
  const settings = workbook.settings[0] ?? {};
  const title =
    typeof settings.form_title === 'string' && settings.form_title.trim().length > 0
      ? settings.form_title.trim()
      : 'Imported survey';

  // ------ Choices: bucket by list_name ------
  // Columns beyond list_name, name and the labels (a `state` column on a
  // county list) are what a narrowed list compares, so they are read too.
  type Extra = Record<string, string>;
  const bucketChoices = (rows: XlsFormChoicesRow[]) => {
    const lists = new Map<string, Choice[]>();
    const extras = new Map<string, Extra[]>();
    const columns = new Map<string, Set<string>>();
    for (const row of rows) {
      const list = typeof row.list_name === 'string' ? row.list_name.trim() : '';
      const value = typeof row.name === 'string' ? row.name.trim() : '';
      const label = pickLabel(row);
      if (!list || !value) continue;
      const bucket = lists.get(list) ?? [];
      bucket.push({ value, label: label || value });
      lists.set(list, bucket);
      const extra: Extra = {};
      for (const [k, v] of Object.entries(row)) {
        if (RESERVED_CHOICE_COLUMNS.has(k) || k.startsWith('label::') || k.startsWith('media::')) continue;
        if (typeof v === 'string' || typeof v === 'number') {
          extra[k.trim()] = String(v).trim();
          const set = columns.get(list) ?? new Set<string>();
          set.add(k.trim());
          columns.set(list, set);
        }
      }
      const ex = extras.get(list) ?? [];
      ex.push(extra);
      extras.set(list, ex);
    }
    return { lists, extras, columns };
  };
  const internal = bucketChoices(workbook.choices);
  const external = bucketChoices(workbook.external_choices ?? []);
  const choicesByList = internal.lists;

  // ------ Walk survey rows with a container stack ------
  // The stack holds the question lists we're currently appending
  // into.  Top-level lives at stack[0]; begin_group / begin_repeat
  // push a new child list and end_group / end_repeat pop.  This
  // mirrors XLSForm's flat-row-with-markers shape.
  const root: Question[] = [];
  type Frame = { container: Question; list: Question[] };
  const stack: Frame[] = [];

  const idsTaken = new Set<string>();

  // What the logic pass needs: which XLSForm name is which question id, each
  // question's type, and which level (the form, or one repeat) it answers at.
  const nameToId = new Map<string, string>();
  const typeOfId = new Map<string, QuestionType>();
  const levelOf = new Map<string, string>();
  interface Pending {
    q: Question & Record<string, unknown>;
    row: Record<string, unknown>;
    rowNo: number;
    level: string;
    isContainer: boolean;
    listName: string | null;
    external: boolean;
  }
  const pending: Pending[] = [];
  const currentLevel = (): string => {
    for (let k = stack.length - 1; k >= 0; k -= 1) {
      if ((stack[k]!.container as { repeat?: boolean }).repeat) return stack[k]!.container.id;
    }
    return 'root';
  };

  function pushTo(q: Question) {
    if (stack.length === 0) {
      root.push(q);
    } else {
      stack[stack.length - 1]!.list.push(q);
    }
  }

  function uniqueId(suggested: string): string {
    let id = sanitizeId(suggested);
    if (!id) id = 'q';
    let candidate = id;
    let n = 2;
    while (idsTaken.has(candidate)) {
      candidate = `${id}_${n}`;
      n += 1;
    }
    idsTaken.add(candidate);
    return candidate;
  }

  // Group and repeat rows carry section logic too (relevant is where
  // Survey123 usually puts it). It is translated in the logic pass below.
  const stashContainer = (q: Question, row: Record<string, unknown>, i: number) => {
    const appearance = typeof row.appearance === 'string' ? row.appearance.trim() : '';
    if (appearance) q.meta = { ...(q.meta ?? {}), xlsform: { appearance } };
    pending.push({
      q: q as Pending['q'],
      row,
      rowNo: i + 2,
      level: currentLevel(),
      isContainer: true,
      listName: null,
      external: false,
    });
  };

  for (let i = 0; i < workbook.survey.length; i += 1) {
    const row = workbook.survey[i];
    if (!row) continue;
    const rawType = typeof row.type === 'string' ? row.type.trim() : '';
    if (!rawType) continue;

    // begin_group / end_group -- container open/close.
    if (rawType === 'begin_group' || rawType === 'begin group') {
      const id = uniqueId(row.name ?? `group_${i + 1}`);
      const q = defaultQuestion('group', id) as Question & {
        repeat?: boolean;
        children?: Question[];
        label: string;
      };
      q.label = pickLabel(row) || 'Group';
      stashContainer(q, row as Record<string, unknown>, i);
      const children: Question[] = [];
      (q as unknown as { children: Question[] }).children = children;
      pushTo(q);
      stack.push({ container: q, list: children });
      continue;
    }
    if (rawType === 'end_group' || rawType === 'end group') {
      stack.pop();
      continue;
    }
    if (rawType === 'begin_repeat' || rawType === 'begin repeat') {
      const id = uniqueId(row.name ?? `repeat_${i + 1}`);
      const q = defaultQuestion('group', id) as Question & {
        repeat?: boolean;
        children?: Question[];
        label: string;
      };
      q.label = pickLabel(row) || 'Repeat';
      // GratisGIS represents repeats as group questions with a
      // `repeat: true` flag (the form-schema's group type carries
      // an optional `repeat` boolean -- see GroupQuestion).  Per
      // user note: "begin_repeat... we have that, we just implement
      // it differently."
      (q as unknown as { repeat: boolean }).repeat = true;
      stashContainer(q, row as Record<string, unknown>, i);
      const children: Question[] = [];
      (q as unknown as { children: Question[] }).children = children;
      pushTo(q);
      stack.push({ container: q, list: children });
      continue;
    }
    if (rawType === 'end_repeat' || rawType === 'end repeat') {
      stack.pop();
      continue;
    }

    // Skip XLSForm meta-questions (start/end/today/deviceid/etc.)
    // -- they have no GratisGIS analogue and aren't user-visible
    // questions.  The runtime stamps its own timestamps via response
    // metadata, so we don't lose anything by dropping them.
    if (META_TYPES.has(rawType)) continue;

    // Resolve type.  For select_one / select_multiple / rank the
    // type column is "select_one <list_name>" so we split once.
    const [typeKey, listName] = splitTypeAndList(rawType);
    const mapping = mapType(typeKey);
    if (!mapping) {
      warnings.push(
        `Row ${i + 2}: unsupported XLSForm type "${rawType}" -- skipped.`,
      );
      continue;
    }

    // Type and appearance combine to pick the GratisGIS question
    // type.  E.g. text + appearance=multiline -> multiline; integer
    // + appearance=spinner -> integer (with a metadata hint).
    const appearance = (row.appearance ?? '').toString().toLowerCase();
    const gType = refineType(mapping, appearance);

    const id = uniqueId(row.name ?? `q_${i + 1}`);
    const q = defaultQuestion(gType, id) as Question & {
      label: string;
      hint?: string;
      required?: boolean | undefined;
      readOnly?: boolean | undefined;
      meta?: Record<string, unknown>;
    };
    q.label = pickLabel(row) || row.name?.toString() || id;

    const hint = typeof row.hint === 'string' ? row.hint : '';
    if (hint.trim().length > 0) q.hint = hint;

    if (parseBoolish(row.required)) q.required = true;
    if (parseBoolish(row.read_only) || parseBoolish(row.readonly)) {
      q.readOnly = true;
    }

    // Choices (select_one / select_multiple / rank).  Attach the
    // matching choices list to the question's `choices` field,
    // which all three select-shaped GratisGIS types share.
    const isExternal = typeKey === 'select_one_external';
    if (listName) {
      const list = (isExternal ? external.lists : choicesByList).get(listName);
      if (!list || list.length === 0) {
        warnings.push(
          `Row ${i + 2}: choice list "${listName}" not found in the choices sheet.`,
        );
      } else if ('choices' in q) {
        (q as unknown as { choices: Choice[] }).choices = list.map((c) => ({
          ...c,
        }));
      }
    }

    // Default value: store on the question if the type carries a
    // `defaultValue` field (most do via shared metadata).  XLSForm
    // defaults are strings; numeric/boolean coercion happens at the
    // runtime side based on question type.
    if (typeof row.default === 'string' && row.default.length > 0) {
      (q as unknown as { defaultValue?: unknown }).defaultValue = row.default;
      // Nothing applies defaultValue when a response starts (only the
      // designer shows it), so say so rather than imply it works.
      warnings.push(
        `Row ${i + 2} ("${q.label}"): default "${row.default}" is kept on the question but is not filled in automatically.`,
      );
    }

    // Logic columns are translated after every question exists, because a
    // rule may name a question that comes later. Until then keep the
    // appearance, which has no logic in it.
    if (appearance.length > 0) q.meta = { ...(q.meta ?? {}), xlsform: { appearance } };
    nameToId.set(typeof row.name === 'string' ? row.name.trim() : id, id);
    typeOfId.set(id, gType);
    levelOf.set(id, currentLevel());
    pending.push({
      q: q as Pending['q'],
      row: row as Record<string, unknown>,
      rowNo: i + 2,
      level: currentLevel(),
      isContainer: false,
      listName: listName ?? null,
      external: isExternal,
    });

    pushTo(q);
  }

  // ------ Logic pass ------
  const logic: XlsFormLogicItem[] = [];
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const containerKids = (q: Question): Question[] =>
    Array.isArray((q as { children?: unknown }).children) ? ((q as { children: Question[] }).children) : [];
  // Questions whose value is not what the spreadsheet computed: a calculation
  // that was not carried, or a list that did not come with the file. A rule
  // that reads one is refused (and so, in turn, is anything that reads that).
  const tainted = new Map<string, string>();
  const textOf = (v: unknown): string => text(v);
  const listMissing = (p: Pending): boolean => {
    if (!p.external) return false;
    const cols = external.columns.get(p.listName ?? '');
    return !cols;
  };
  for (const p of pending) {
    if (!p.isContainer && p.external && listMissing(p)) {
      tainted.set(p.q.id, 'its choice list is not in the file, so its answers are not the ones the spreadsheet expects.');
    }
  }
  const envFor = (p: Pending): TranslateEnv => ({
    idOf: (name) => {
      const id = nameToId.get(name);
      return id && levelOf.get(id) === p.level ? id : undefined;
    },
    typeOf: (id) => typeOfId.get(id),
    selfId: p.isContainer ? undefined : p.q.id,
    blocked: (id) => tainted.get(id),
  });
  // Stage 0: calculations first, to a fixed point, so a rule never runs on a
  // value this import left blank (including through a chain of calculations).
  const calcResult = new Map<Pending, ReturnType<typeof translateCalculation>>();
  for (let round = 0; round < pending.length + 1; round += 1) {
    let changed = false;
    for (const p of pending) {
      if (p.isContainer) continue;
      const calc = text(p.row.calculation);
      if (!calc) continue;
      const t = translateCalculation(calc, envFor(p));
      calcResult.set(p, t);
      if (!t.ok && !tainted.has(p.q.id)) {
        tainted.set(p.q.id, `its calculation "${calc.length > 80 ? `${calc.slice(0, 80)}...` : calc}" was not carried over, so it stays blank.`);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const noteFor = (p: Pending, raw: Record<string, string>) => {
    const q = p.q;
    const label = (q as { label?: string }).label ?? q.id;
    return (column: XlsFormLogicItem['column'], original: string, status: XlsFormLogicItem['status'], reason?: string, effect?: string): void => {
      logic.push({
        row: p.rowNo,
        questionId: q.id,
        label,
        column,
        original,
        status,
        ...(reason ? { reason } : {}),
        ...(effect ? { effect } : {}),
      });
      if (status === 'not-carried') {
        raw[column] = original;
        const notes = notesOf(p);
        notes[column] = { ...(reason ? { reason } : {}), ...(effect ? { effect } : {}) };
        warnings.push(`Row ${p.rowNo} ("${label}"): ${column} "${original}" was not carried over. ${reason ?? ''} ${effect ?? ''}`.replace(/\s+/g, ' ').trim());
      }
    };
  };
  const noteMap = new Map<Pending, Record<string, { reason?: string; effect?: string }>>();
  const notesOf = (p: Pending): Record<string, { reason?: string; effect?: string }> => {
    let n = noteMap.get(p);
    if (!n) { n = {}; noteMap.set(p, n); }
    return n;
  };
  const raws = new Map<Pending, Record<string, string>>();
  const rawOf = (p: Pending): Record<string, string> => {
    let r = raws.get(p);
    if (!r) { r = {}; raws.set(p, r); }
    return r;
  };
  const isRequiredOn = (q: Question): boolean => (q as { required?: unknown }).required !== undefined && (q as { required?: unknown }).required !== false;
  const pendingOf = new Map<string, Pending>();
  for (const pp of pending) pendingOf.set(pp.q.id, pp);
  const dropRequiredOf = (p: Pending, k: Question, why: string): void => {
    if (!isRequiredOn(k)) return;
    (k as { required?: unknown }).required = false;
    const kl = (k as { label?: string }).label ?? k.id;
    const original = text(pendingOf.get(k.id)?.row.required) || 'yes';
    const effect = 'Required was turned off for now, otherwise a collector could not submit the form.';
    logic.push({ row: p.rowNo, questionId: k.id, label: kl, column: 'required', original, status: 'not-carried', reason: why, effect });
    warnings.push(`Row ${p.rowNo} ("${kl}"): Required was turned off because ${why}`);
    // Saved on the question, so the review panel and the share warning list it after a reload.
    const meta = (k.meta ?? {}) as { xlsform?: Record<string, string>; xlsformNotes?: Record<string, unknown> };
    k.meta = {
      ...(k.meta ?? {}),
      xlsform: { ...(meta.xlsform ?? {}), required: original },
      xlsformNotes: { ...(meta.xlsformNotes ?? {}), required: { reason: why, effect } },
    };
  };

  // Stage A: expression-valued required and read_only, before anything can
  // turn required off, so a later drop always wins.
  for (const p of pending) {
    if (p.isContainer) continue;
    const q = p.q;
    const env = envFor(p);
    const note = noteFor(p, rawOf(p));
    for (const col of ['required', 'read_only'] as const) {
      const v = textOf(col === 'read_only' ? (p.row.read_only ?? p.row.readonly) : p.row.required);
      if (!v || /^(yes|true|1|no|false|0)$/i.test(v)) continue;
      const t = translateBoolean(v, env);
      if (t.ok) {
        (q as Record<string, unknown>)[col === 'read_only' ? 'readOnly' : 'required'] = t.value;
        note(col, v, 'carried');
      } else {
        note(col, v, 'not-carried', t.reason, col === 'required' ? 'The question is not required.' : 'The question stays editable.');
      }
    }
  }

  // Stage B: relevant, constraint, calculation, choice_filter, trigger.
  for (const p of pending) {
    const q = p.q;
    const env = envFor(p);
    const raw = rawOf(p);
    const note = noteFor(p, raw);

    const relevant = text(p.row.relevant);
    if (relevant) {
      const t = translateBoolean(relevant, env);
      if (t.ok) {
        (q as { visibleIf?: unknown }).visibleIf = t.value;
        note('relevant', relevant, 'carried');
      } else {
        note('relevant', relevant, 'not-carried', t.reason, p.isContainer ? 'The section stays visible.' : 'The question stays visible.');
        if (p.isContainer) {
          const inside = (c: Question): void => {
            for (const k of containerKids(c)) {
              dropRequiredOf(p, k, "the visibility rule of its section was not carried over.");
              inside(k);
            }
          };
          inside(q);
        } else dropRequiredOf(p, q, 'its visibility rule was not carried over.');
      }
    }
    if (p.isContainer) {
      const rc = text(p.row.repeat_count);
      if (rc) note('repeat_count', rc, 'not-carried', 'A fixed or calculated number of repeats is not translated.', 'People add as many entries as they need.');
    } else {
      const constraint = text(p.row.constraint);
      if (constraint) {
        const t = translateBoolean(constraint, env);
        if (t.ok) {
          (q as { constraint?: unknown }).constraint = t.value;
          const msg = text(p.row.constraint_message) || pickLabelOf(p.row, 'constraint_message');
          if (msg) (q as { message?: string }).message = msg;
          note('constraint', constraint, 'carried');
        } else note('constraint', constraint, 'not-carried', t.reason, 'No check is applied to the answer.');
      }
      const calc = text(p.row.calculation);
      if (calc) {
        const t = calcResult.get(p);
        if (t && t.ok) {
          (q as { calculate?: unknown }).calculate = t.value;
          note('calculation', calc, 'carried');
        } else {
          note('calculation', calc, 'not-carried', t && !t.ok ? t.reason : 'Not translated.', 'No value is calculated.');
          dropRequiredOf(p, q, 'its calculation was not carried over.');
        }
      }
      const trigger = text(p.row.trigger);
      if (trigger) note('trigger', trigger, 'not-carried', 'A trigger recalculates a value when another answer changes, which is not translated.', 'The value is not recalculated by that answer.');
      const filter = text(p.row.choice_filter);
      if (filter && p.listName) {
        const src = p.external ? external : internal;
        const columns = src.columns.get(p.listName) ?? new Set<string>();
        const t = translateChoiceFilter(filter, env, columns);
        if (t.ok && opts.narrowLists === true) {
          const extras = src.extras.get(p.listName) ?? [];
          const choices = (q as unknown as { choices?: Choice[] }).choices ?? [];
          choices.forEach((c, k) => {
            const vals: Record<string, string> = {};
            for (const col of columns) vals[col] = extras[k]?.[col] ?? '';
            c.values = vals;
          });
          (q as { choiceFilter?: unknown }).choiceFilter = t.value;
          note('choice_filter', filter, 'carried');
        } else if (t.ok) {
          note('choice_filter', filter, 'not-carried', 'Narrowing a list from an earlier answer is not available yet; it will carry over when it is.', 'The list shows every choice.');
        } else note('choice_filter', filter, 'not-carried', t.reason, 'The list shows every choice.');
      } else if (filter) note('choice_filter', filter, 'not-carried', 'The question has no choice list to narrow.', 'The list shows every choice.');
    }
  }
  for (const [p, raw] of raws) {
    if (Object.keys(raw).length > 0) {
      const q = p.q;
      const prev = ((q.meta as { xlsform?: Record<string, string> } | undefined)?.xlsform) ?? {};
      q.meta = { ...(q.meta ?? {}), xlsform: { ...prev, ...raw }, xlsformNotes: { ...((q.meta as { xlsformNotes?: Record<string, unknown> } | undefined)?.xlsformNotes ?? {}), ...notesOf(p) } };
    }
  }

  if (stack.length > 0) {
    warnings.push(
      `${stack.length} unclosed group(s) at end of survey -- treated as still open.`,
    );
  }

  const schema: FormSchema = {
    schemaVersion: CURRENT_FORM_SCHEMA_VERSION,
    id: opts.itemId,
    title,
    questions: root,
  };

  return { schema, warnings, logic };
}

// -------------------- helpers --------------------

/**
 * Pick the user-facing label from a row.  Prefer the bare `label`
 * column; otherwise fall back to the first `label::*` variant the
 * row carries (multi-language XLSForms).
 */
function pickLabel(
  row: XlsFormSurveyRow | XlsFormChoicesRow,
): string {
  const direct = typeof row.label === 'string' ? row.label.trim() : '';
  if (direct.length > 0) return direct;
  for (const k of Object.keys(row)) {
    if (!k.startsWith('label::')) continue;
    const v = (row as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

/**
 * Split a XLSForm type string into the bare type and the optional
 * choice-list name.  `select_one yes_no` -> ['select_one', 'yes_no'].
 * `integer` -> ['integer', null].
 */
function splitTypeAndList(raw: string): [string, string | null] {
  const m = raw.match(/^(\S+)\s+(\S+)$/);
  if (m) return [m[1]!.toLowerCase(), m[2]!];
  return [raw.toLowerCase(), null];
}

/** Pure XLSForm type -> GratisGIS QuestionType candidate (before
 *  appearance-driven refinement). */
function mapType(typeKey: string): QuestionType | null {
  switch (typeKey) {
    case 'text':
      return 'text';
    case 'integer':
      return 'integer';
    case 'decimal':
      return 'number';
    case 'date':
      return 'date';
    case 'time':
      return 'time';
    case 'datetime':
    case 'dateTime':
      return 'datetime';
    case 'geopoint':
      return 'geopoint';
    case 'geotrace':
      return 'geotrace';
    case 'geoshape':
      return 'geoshape';
    case 'image':
      return 'photo';
    case 'audio':
      return 'audio';
    case 'video':
      return 'video';
    case 'file':
      return 'file';
    case 'barcode':
      return 'barcode';
    case 'note':
      return 'note';
    case 'acknowledge':
      return 'acknowledge';
    case 'calculate':
      return 'calculated';
    case 'hidden':
      return 'hidden';
    case 'range':
      return 'slider';
    case 'rank':
      return 'ranking';
    case 'select_one':
    case 'select-one':
    case 'select_one_external':
      return 'select-one';
    case 'select_multiple':
    case 'select-multiple':
      return 'select-many';
    default:
      return null;
  }
}

/**
 * Apply XLSForm appearance-driven refinement.  Examples:
 *   - text + multiline -> multiline
 *   - text + url -> url
 *   - select_one + likert -> matrix-rating (single)
 *   - integer + signature -> signature
 * Falls back to the base mapping when the appearance doesn't change
 * the type.
 */
function refineType(
  base: QuestionType,
  appearance: string,
): QuestionType {
  if (base === 'text') {
    if (appearance.includes('multiline') || appearance.includes('multi-line')) {
      return 'multiline';
    }
    if (appearance.includes('url')) return 'url';
    if (appearance.includes('email')) return 'email';
  }
  if (base === 'integer') {
    if (appearance.includes('rating') || appearance.includes('distress')) {
      return 'rating';
    }
  }
  return base;
}

/** XLSForm meta-question types we drop on import. */
/** Choice-sheet columns that are not data a narrowed list compares. */
const RESERVED_CHOICE_COLUMNS = new Set(['list_name', 'name', 'label', 'image', 'audio', 'video', 'order']);

/** A column's text in the first language it is written in (`constraint_message::English`). */
function pickLabelOf(row: Record<string, unknown>, column: string): string {
  for (const k of Object.keys(row)) {
    if (!k.startsWith(`${column}::`)) continue;
    const v = row[k];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

const META_TYPES = new Set([
  'start',
  'end',
  'today',
  'deviceid',
  'subscriberid',
  'simserial',
  'phonenumber',
  'username',
  'email',
  'audit',
  'start-geopoint',
  'start_geopoint',
]);

/** Truthy-strings used by XLSForm authors. */
function parseBoolish(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === 'yes' || v === 'true' || v === '1';
}

/**
 * Trim a candidate id down to the regex shape GratisGIS uses for
 * question ids (start with a letter or underscore, alphanumerics +
 * underscore thereafter).  XLSForm name columns sometimes carry
 * hyphens or unicode; we ASCII-fold them to keep downstream code
 * (column-name generation, expression refs) deterministic.
 */
function sanitizeId(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  const s = raw
    .trim()
    .normalize('NFKD')
    .replace(/[^\w]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|(?<!_)_+$/g, '');
  if (!s) return '';
  if (/^[0-9]/.test(s)) return `q_${s}`;
  return s;
}
