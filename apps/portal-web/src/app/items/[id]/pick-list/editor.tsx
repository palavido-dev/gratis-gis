// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { isStaleItemSave, useGuardedItemPatch } from '@/lib/item-version';
import { useT } from '@/lib/i18n/locale-context';
import { useMemo, useRef, useState, useTransition } from 'react';
import { pickListSaveKey } from '@/lib/pick-list-save-key';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  FileSpreadsheet,
  FileUp,
  Loader2,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';
import { readXlsx } from '@/lib/xlsx';
import { parsePickListMatrix } from '@/lib/pick-list-import';
import type {
  PickListColumn,
  PickListData,
  PickListEntry,
} from '@gratis-gis/shared-types';
import {
  MAX_PICK_LIST_COLUMNS,
  PICK_LIST_RESERVED_COLUMNS,
  pickListColumnKey,
  pickListValue,
} from '@gratis-gis/shared-types';
import { DEFAULT_PICK_LIST } from '@gratis-gis/shared-types';
import { parseApiError } from '@/lib/api-error';

/**
 * Detail-page editor for a `pick_list` item.
 *
 * Features:
 *  - Manual add / edit / reorder / delete of entries
 *  - CSV upload (headers: code,label,description)
 *  - Excel .xlsx upload (first sheet, first row = headers)
 *  - Paste-from-clipboard (tab- or comma-delimited)
 *  - Duplicate-code policy toggle (merge vs reject)
 *  - Optional author-only note
 *
 * Persistence: the whole PickListData blob is PATCHed to the item.
 * The server stores it opaquely; referenced domains resolve at
 * read time (see feature-service field domain of type
 * `coded-value-ref`).
 */
interface Props {
  itemId: string;
  /** The item's updatedAt as loaded; guards saves against a newer one. */
  updatedAt?: string;
  initial: PickListData;
  canEdit: boolean;
}

type DupePolicy = 'reject' | 'replace';

export function PickListEditor({ itemId, initial, canEdit, updatedAt }: Props) {
  const t = useT();
  const patchItem = useGuardedItemPatch(itemId, updatedAt);
  const router = useRouter();
  const [data, setData] = useState<PickListData>(() => ({
    ...DEFAULT_PICK_LIST,
    ...initial,
    entries: Array.isArray(initial?.entries) ? initial.entries.slice() : [],
    version: 3,
  }));
  // The entries as last saved, in the shape save() sends. Dirty is a
  // comparison against this, not a reference check: `data` starts as
  // a fresh copy of `initial`, so `data !== initial` was true on load
  // and stayed true after a save.
  const [savedKey, setSavedKey] = useState(() => pickListSaveKey(data));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importInfo, setImportInfo] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [dupePolicy, setDupePolicy] = useState<DupePolicy>('replace');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [newColumn, setNewColumn] = useState('');
  const [, startTransition] = useTransition();
  const fileRef = useRef<HTMLInputElement | null>(null);

  const dirty = useMemo(
    () => pickListSaveKey(data) !== savedKey,
    [data, savedKey],
  );

  function updateEntries(next: PickListEntry[]) {
    setData((prev) => ({ ...prev, entries: next }));
  }

  function addBlankRow() {
    updateEntries([...data.entries, { code: '', label: '' }]);
  }

  function updateRow(i: number, patch: Partial<PickListEntry>) {
    const next = data.entries.slice();
    next[i] = { ...next[i]!, ...patch };
    updateEntries(next);
  }

  function removeRow(i: number) {
    const next = data.entries.slice();
    next.splice(i, 1);
    updateEntries(next);
  }

  function moveRow(i: number, dir: -1 | 1) {
    const j = i + dir;
    if (j < 0 || j >= data.entries.length) return;
    const next = data.entries.slice();
    const tmp = next[i]!;
    next[i] = next[j]!;
    next[j] = tmp;
    updateEntries(next);
  }

  const rowTemplate = `2fr 3fr 3fr${(data.columns ?? []).map(() => ' 3fr').join('')} auto`;

  function addColumn() {
    const label = newColumn.trim();
    const key = pickListColumnKey(label);
    const cols = data.columns ?? [];
    if (!key) return setError('Give the column a name that starts with a letter.');
    if (PICK_LIST_RESERVED_COLUMNS.includes(key)) return setError(`"${label}" is already a built-in column.`);
    if (cols.some((c) => c.key === key)) return setError('This list already has a column with that name.');
    if (cols.length >= MAX_PICK_LIST_COLUMNS) return setError(`A list can have at most ${MAX_PICK_LIST_COLUMNS} extra columns.`);
    setError(null);
    setData((prev) => ({ ...prev, columns: [...cols, { key, label }] }));
    setNewColumn('');
  }

  function removeColumn(key: string) {
    setData((prev) => ({
      ...prev,
      columns: (prev.columns ?? []).filter((c) => c.key !== key),
      entries: prev.entries.map((e) => {
        if (!e.values || !(key in e.values)) return e;
        const { [key]: _gone, ...rest } = e.values;
        void _gone;
        return { ...e, values: rest };
      }),
    }));
  }

  function renameColumn(key: string, label: string) {
    setData((prev) => ({
      ...prev,
      columns: (prev.columns ?? []).map((c) => (c.key === key ? { ...c, label } : c)),
    }));
  }

  // --- Import paths ---------------------------------------------------

  /**
   * Merge a batch of parsed entries into the current list per the
   * configured duplicate-code policy. Returns a user-facing summary
   * for the toast surface.
   */
  function applyImport(parsed: { entries: PickListEntry[]; columns: PickListColumn[]; skippedHeadings: string[] }): string {
    const rows = parsed.entries;
    const existing = new Map(data.entries.map((e) => [e.code, e]));
    let added = 0;
    let replaced = 0;
    let skipped = 0;
    const next = data.entries.slice();
    for (const row of rows) {
      if (!row.code) continue;
      if (existing.has(row.code)) {
        if (dupePolicy === 'replace') {
          const idx = next.findIndex((e) => e.code === row.code);
          if (idx >= 0) next[idx] = { ...next[idx]!, ...row, ...(row.values ? { values: { ...next[idx]!.values, ...row.values } } : {}) };
          replaced += 1;
        } else {
          skipped += 1;
        }
      } else {
        next.push(row);
        existing.set(row.code, row);
        added += 1;
      }
    }
    setData((prev) => ({ ...prev, entries: next, columns: parsed.columns }));
    return `Imported ${rows.length} row${rows.length === 1 ? '' : 's'}: ${added} added, ${replaced} replaced, ${skipped} skipped.${
      parsed.skippedHeadings.length > 0
        ? ` Columns not imported (use letters a to z in the heading): ${parsed.skippedHeadings.join(', ')}.`
        : ''
    }`;
  }

  async function handleCsvFile(file: File) {
    setError(null);
    setImporting(true);
    try {
      const text = await file.text();
      const rows = parseDelimited(text);
      const parsed = parsePickListMatrix(rows, data.columns);
      if (parsed.entries.length === 0) {
        setError('No rows parsed. Expected headers: code, label, description?');
        return;
      }
      setImportInfo(applyImport(parsed));
    } catch (err) {
      setError((err as Error).message || 'CSV import failed');
    } finally {
      setImporting(false);
    }
  }

  async function handleXlsxFile(file: File) {
    setError(null);
    setImporting(true);
    try {
      const buf = await file.arrayBuffer();
      const wb = await readXlsx(buf);
      const firstSheet = wb.sheetNames[0];
      if (!firstSheet) {
        setError('The .xlsx has no sheets.');
        return;
      }
      // The vendored reader hands back a raw matrix already (#51);
      // we do our own header resolution so both CSV and XLSX paths
      // share the same parser. Drop entirely-blank rows here -- the
      // reader emits them as empty arrays for layout reasons but
      // the parser downstream expects no leading blanks.
      const matrix = wb
        .sheetToMatrix(firstSheet)
        .filter((row) => row.some((cell) => cell !== ''));
      const parsed = parsePickListMatrix(matrix, data.columns);
      if (parsed.entries.length === 0) {
        setError(
          `No rows parsed from sheet "${firstSheet}". Expected headers: code, label, description?`,
        );
        return;
      }
      setImportInfo(applyImport(parsed));
    } catch (err) {
      setError((err as Error).message || 'Excel import failed');
    } finally {
      setImporting(false);
    }
  }

  async function handleFile(file: File) {
    const name = file.name.toLowerCase();
    // Legacy .xls (BIFF) is not a ZIP, so the .xlsx reader cannot open
    // it and fails with an internal error. Say what to do instead.
    if (name.endsWith('.xls')) {
      setError('Old .xls files are not supported. Save it as .xlsx or CSV and import that.');
      return;
    }
    if (name.endsWith('.xlsx')) {
      await handleXlsxFile(file);
    } else {
      await handleCsvFile(file);
    }
  }

  function applyPaste() {
    setError(null);
    const text = pasteText.trim();
    if (!text) return;
    try {
      const rows = parseDelimited(text);
      const parsed = parsePickListMatrix(rows, data.columns);
      if (parsed.entries.length === 0) {
        setError(
          'No rows parsed. Paste either CSV / TSV with headers (code,label,description) or a plain list of `code,label` rows.',
        );
        return;
      }
      setImportInfo(applyImport(parsed));
      setPasteText('');
      setPasteOpen(false);
    } catch (err) {
      setError((err as Error).message || 'Paste import failed');
    }
  }

  // --- Save -----------------------------------------------------------

  async function save() {
    setError(null);
    // Block saves with empty codes or duplicate codes: the server
    // doesn't enforce this today but domain-reference consumers
    // depend on it.
    const codes = new Set<string>();
    for (const [i, e] of data.entries.entries()) {
      if (!e.code.trim() || !e.label.trim()) {
        setError(`Row ${i + 1} is missing a code or label.`);
        return;
      }
      if (codes.has(e.code.trim())) {
        setError(`Row ${i + 1}: duplicate code "${e.code.trim()}".`);
        return;
      }
      codes.add(e.code.trim());
    }

    setSaving(true);
    try {
      const res = await patchItem({
        data: {
          ...data,
          entries: data.entries.map((e) => ({
            code: e.code.trim(),
            label: e.label.trim(),
            ...(e.description?.trim()
              ? { description: e.description.trim() }
              : {}),
            ...cleanValues(e, data.columns),
          })),
          ...(data.columns && data.columns.length > 0 ? { columns: data.columns } : { columns: undefined }),
        },
      });
      if (isStaleItemSave(res)) {
        setError(t('common.itemChangedElsewhere'));
        return;
      }
      if (!res.ok) {
        setError(await parseApiError(res, 'Save failed'));
        return;
      }
      setSavedKey(pickListSaveKey(data));
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
      startTransition(() => router.refresh());
    } finally {
      setSaving(false);
    }
  }

  // --- Render ---------------------------------------------------------

  return (
    <div className="space-y-4">
      {!canEdit ? (
        <div className="rounded-md border border-border bg-surface-1 p-3 text-xs text-muted">
          Read-only view: you don&apos;t have edit access to this pick list.
        </div>
      ) : null}

      <section className="rounded-lg border border-border bg-surface-1">
        <header className="border-b border-border px-3 py-2">
          <h2 className="text-sm font-semibold text-ink-0">Extra columns</h2>
          <p className="text-xs text-muted">
            Add columns such as a common name or a scientific name. A layer rule can
            read them to fill a field when someone picks a code.
          </p>
        </header>
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          {(data.columns ?? []).map((c) => (
            <span key={c.key} className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-1 pl-2">
              <input
                type="text"
                value={c.label}
                onChange={(e) => renameColumn(c.key, e.target.value)}
                aria-label={`Heading of ${c.key}`}
                disabled={!canEdit}
                className="h-7 w-32 bg-transparent text-xs focus:outline-hidden disabled:opacity-60"
              />
              {canEdit ? (
                <button
                  type="button"
                  onClick={() => removeColumn(c.key)}
                  title={`Remove column ${c.label}`}
                  className="inline-flex h-7 w-7 items-center justify-center text-muted hover:text-danger"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </span>
          ))}
          {canEdit ? (
            <span className="inline-flex items-center gap-1">
              <input
                type="text"
                value={newColumn}
                onChange={(e) => setNewColumn(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addColumn();
                  }
                }}
                placeholder="New column, e.g. Common name"
                className="h-8 w-56 rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
              />
              <button
                type="button"
                onClick={addColumn}
                disabled={!newColumn.trim()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" /> Add column
              </button>
            </span>
          ) : null}
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface-1">
        <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          <h2 className="text-sm font-semibold text-ink-0">Entries</h2>
          <span className="text-xs text-muted">
            {data.entries.length} {data.entries.length === 1 ? 'row' : 'rows'}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {canEdit ? (
              <>
                <label
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2"
                  title="Import from CSV or Excel file"
                >
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".csv,.tsv,.txt,.xlsx"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleFile(f);
                      e.target.value = '';
                    }}
                  />
                  {importing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FileUp className="h-3.5 w-3.5" />
                  )}
                  Import file
                </label>
                <button
                  type="button"
                  onClick={() => setPasteOpen((v) => !v)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2"
                  title="Paste rows from clipboard"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" />
                  Paste
                </button>
                <button
                  type="button"
                  onClick={addBlankRow}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add row
                </button>
              </>
            ) : null}
          </div>
        </header>

        {canEdit ? (
          <div className="border-b border-border bg-surface-0 px-3 py-2">
            <label className="flex items-center gap-2 text-2xs text-muted">
              On duplicate code during import:
              <select
                value={dupePolicy}
                onChange={(e) => setDupePolicy(e.target.value as DupePolicy)}
                className="h-7 rounded border border-border bg-surface-1 px-1 text-2xs"
              >
                <option value="replace">replace label + description (import wins)</option>
                <option value="reject">skip duplicate rows (existing wins)</option>
              </select>
            </label>
          </div>
        ) : null}

        {pasteOpen ? (
          <div className="border-b border-border bg-surface-0 p-3">
            <p className="mb-1.5 flex items-center gap-1 text-2xs text-muted">
              <FileSpreadsheet className="h-3 w-3" />
              Paste CSV/TSV rows. First row can be headers (
              <code className="rounded bg-surface-2 px-1">code,label,description</code>
              ) or just data.
            </p>
            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={`code,label,description\nHIGH,High priority,\nMED,Medium priority,\nLOW,Low priority,`}
              rows={5}
              className="w-full rounded-md border border-border bg-surface-1 px-2 py-1 font-mono text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
            <div className="mt-2 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setPasteOpen(false);
                  setPasteText('');
                }}
                className="h-8 rounded-md border border-border bg-surface-1 px-2 text-xs text-ink-1 hover:bg-surface-2"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={applyPaste}
                disabled={!pasteText.trim()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-2 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" /> Apply
              </button>
            </div>
          </div>
        ) : null}

        {data.entries.length === 0 ? (
          <div className="px-3 py-8 text-center text-sm text-muted">
            No entries yet. Add rows manually, import a CSV/Excel file, or
            paste from the clipboard.
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {data.entries.map((entry, i) => (
              <li
                key={`${i}`}
                className="grid items-start gap-2 px-3 py-2"
                style={{ gridTemplateColumns: rowTemplate }}
              >
                <input
                  type="text"
                  value={entry.code}
                  onChange={(e) => updateRow(i, { code: e.target.value })}
                  placeholder="CODE"
                  disabled={!canEdit}
                  className="h-8 rounded-md border border-border bg-surface-1 px-2 font-mono text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60"
                />
                <input
                  type="text"
                  value={entry.label}
                  onChange={(e) => updateRow(i, { label: e.target.value })}
                  placeholder="Human label"
                  disabled={!canEdit}
                  className="h-8 rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60"
                />
                <input
                  type="text"
                  value={entry.description ?? ''}
                  onChange={(e) => updateRow(i, { description: e.target.value })}
                  placeholder="Description (optional)"
                  disabled={!canEdit}
                  className="h-8 rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60"
                />
                {(data.columns ?? []).map((c) => (
                  <input
                    key={c.key}
                    type="text"
                    value={pickListValue(entry, c.key)}
                    onChange={(e) =>
                      updateRow(i, { values: { ...entry.values, [c.key]: e.target.value } })
                    }
                    placeholder={c.label}
                    aria-label={c.label}
                    disabled={!canEdit}
                    className="h-8 rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60"
                  />
                ))}
                {canEdit ? (
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => moveRow(i, -1)}
                      disabled={i === 0}
                      title="Move up"
                      className="inline-flex h-8 w-7 items-center justify-center rounded border border-border bg-surface-1 text-muted hover:bg-surface-2 disabled:opacity-30"
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => moveRow(i, 1)}
                      disabled={i === data.entries.length - 1}
                      title="Move down"
                      className="inline-flex h-8 w-7 items-center justify-center rounded border border-border bg-surface-1 text-muted hover:bg-surface-2 disabled:opacity-30"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeRow(i)}
                      title="Remove row"
                      className="inline-flex h-8 w-7 items-center justify-center rounded border border-border bg-surface-1 text-muted hover:bg-danger/10 hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {canEdit ? (
        <section className="rounded-lg border border-border bg-surface-1 p-3">
          <label className="block text-xs">
            <span className="mb-1 block uppercase tracking-wide text-muted">
              Author note (optional)
            </span>
            <textarea
              value={data.note ?? ''}
              onChange={(e) =>
                setData((prev) => ({ ...prev, note: e.target.value }))
              }
              placeholder="Source, stewardship, review cadence, anything the next maintainer should know."
              rows={2}
              className="w-full rounded-md border border-border bg-surface-1 px-2 py-1 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
            <span className="mt-1 block text-2xs text-muted">
              Only shown to authors with edit access.
            </span>
          </label>
        </section>
      ) : null}

      {error ? (
        <p
          role="alert"
          className="flex items-center gap-1.5 text-sm text-danger"
        >
          <AlertTriangle className="h-4 w-4" />
          {error}
        </p>
      ) : null}

      {importInfo ? (
        <p className="flex items-center gap-1.5 text-sm text-success">
          <Check className="h-4 w-4" />
          {importInfo}
        </p>
      ) : null}

      {canEdit ? (
        <div className="flex items-center justify-end gap-2">
          {saved ? (
            <span className="inline-flex items-center gap-1 text-xs text-success">
              <Check className="h-3.5 w-3.5" /> Saved
            </span>
          ) : null}
          <button
            type="button"
            onClick={save}
            disabled={saving || !dirty}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-50"
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            Save pick list
          </button>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Delimited-text helpers
// ---------------------------------------------------------------------------

/**
 * Minimal CSV / TSV parser. Handles:
 *   - Commas or tabs as field delimiter (whichever is more common on row 1)
 *   - Quoted fields with embedded commas and doubled "" escapes
 *   - CRLF or LF line endings
 *
 * Deliberately NOT a full RFC 4180 impl: we don't need escaped newlines
 * inside quoted fields for the pick-list use case. Imports with that
 * shape can go through the .xlsx path instead.
 */
function parseDelimited(text: string): string[][] {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const firstLine = normalized.split('\n', 1)[0] ?? '';
  const delim =
    (firstLine.match(/\t/g)?.length ?? 0) >
    (firstLine.match(/,/g)?.length ?? 0)
      ? '\t'
      : ',';

  const rows: string[][] = [];
  const lines = normalized.split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    const fields: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') {
            cur += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          cur += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === delim) {
          fields.push(cur);
          cur = '';
        } else {
          cur += ch;
        }
      }
    }
    fields.push(cur);
    rows.push(fields);
  }
  return rows;
}

/** The `values` an entry saves: only declared columns, trimmed, blanks dropped. */
function cleanValues(
  e: PickListEntry,
  columns: readonly PickListColumn[] | undefined,
): { values?: Record<string, string> } {
  const out: Record<string, string> = {};
  for (const c of columns ?? []) {
    const v = pickListValue(e, c.key).trim();
    if (v) out[c.key] = v;
  }
  return Object.keys(out).length > 0 ? { values: out } : {};
}
