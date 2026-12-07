// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * A feature's related records, in the collect form and in the tapped
 * feature sheet: one card per related table with its count, the latest
 * few records (newest first), "See all", and a full-width button named
 * for what is being added ("Add sampling visit", "Add lithic raw
 * material"), never a fixed word (Matt, Dec 6).
 *
 * Both surfaces used to carry their own copy of this list, which is
 * how they drifted apart (the sheet had no Add at all).
 */
import { useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import { pickRowTitle } from '@/lib/field-form';
import {
  RELATED_PREVIEW_COUNT,
  orderRelatedRows,
  relatedAddName,
  relatedSummaryText,
} from '@/lib/field-related';
// Types only, so this import back into the runtime is erased at
// compile time (the same pattern as ./field-surfaces).
import type {
  EditableLayer,
  RelatedChildLayer,
  RelatedFeature,
  RelatedRowsState,
} from './field-runtime';

/** The DOM id of one related table's card, for the jump chips. */
export function relatedSectionId(prefix: string, layerKey: string): string {
  return `${prefix}-related-${layerKey}`;
}

export function RelatedRecordsSection({
  childLayers,
  rowsByChild,
  resolveChild,
  onAdd,
  onOpen,
  justAddedLayerKey,
  idPrefix,
}: {
  childLayers: readonly RelatedChildLayer[];
  rowsByChild: Record<string, RelatedRowsState>;
  /** The child's editable layer when this account may write it, else
   *  undefined (the card still shows, with Add and Open off). */
  resolveChild: (layerKey: string) => EditableLayer | undefined;
  /** Omitted where adding is not offered. */
  onAdd?: (child: EditableLayer, link: RelatedChildLayer) => void;
  onOpen: (child: EditableLayer, row: RelatedFeature) => void;
  /** The table a record was just added to: its button reads "Add
   *  another", for runs of several samples at one site. */
  justAddedLayerKey?: string | null;
  /** Prefix for the cards' DOM ids; see relatedSectionId. */
  idPrefix: string;
}) {
  const t = useT();
  const locale = useLocale();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  return (
    <div className="space-y-5">
      {childLayers.map((c) => {
        const child = resolveChild(c.layerKey);
        const state = rowsByChild[c.layerKey];
        const rows = state ? orderRelatedRows(state.rows, c.sortField) : [];
        const open = expanded[c.layerKey] === true;
        const shown = open ? rows : rows.slice(0, RELATED_PREVIEW_COUNT);
        const name = relatedAddName(c.recordName, locale);
        const again = justAddedLayerKey === c.layerKey;
        return (
          <section
            key={c.layerKey}
            id={relatedSectionId(idPrefix, c.layerKey)}
            className="scroll-mt-2 space-y-2"
          >
            <h3 className="flex items-center gap-2 text-base font-semibold text-ink-0">
              <span className="truncate">{c.layerLabel}</span>
              {state && !state.loading ? (
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-surface-2 px-1.5 text-sm font-semibold text-ink-1">
                  {rows.length}
                </span>
              ) : null}
              {!state || state.loading ? (
                <Loader2 className="h-4 w-4 animate-spin text-muted" aria-hidden="true" />
              ) : null}
            </h3>

            {state && !state.loading && state.error ? (
              <p className="text-sm text-danger">
                {t('fieldRuntime.relatedLoadErrorShort', {
                  layer: c.layerLabel,
                  error: state.error,
                })}
              </p>
            ) : null}
            {state && !state.loading && !state.error && rows.length === 0 ? (
              <p className="text-sm text-muted">{t('fieldRuntime.relatedNone')}</p>
            ) : null}

            {shown.length > 0 ? (
              <ul className="space-y-1.5">
                {shown.map((row) => {
                  // Rows from the outbox have no server record to open
                  // yet: the form reads from the API, not the queue.
                  const pending = row._pending === true;
                  const canOpen = !!child && !pending;
                  const summary = relatedSummaryText(row, c.summaryField, locale);
                  return (
                    <li
                      key={row.id}
                      className={
                        'flex min-h-[44px] items-center justify-between gap-2 rounded-md border px-3 py-2 ' +
                        (pending ? 'border-warn/40 bg-warn/10' : 'border-border bg-surface-0')
                      }
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-base text-ink-0">
                          {pickRowTitle(row.properties) ?? row.id.slice(0, 8)}
                          {pending ? (
                            <span className="ml-2 inline-flex items-center rounded bg-warn/25 px-1.5 py-0.5 text-sm font-medium text-warn">
                              {t('fieldRuntime.relatedUnsynced')}
                            </span>
                          ) : null}
                        </p>
                        {summary ? (
                          <p className="truncate text-sm text-muted">{summary}</p>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        disabled={!canOpen}
                        onClick={() => {
                          if (canOpen && child) onOpen(child, row);
                        }}
                        title={
                          pending
                            ? t('fieldRuntime.relatedWaitingSync')
                            : child
                              ? t('fieldRuntime.relatedOpenTitle', { layer: c.layerLabel })
                              : t('fieldRuntime.relatedNoEditAccess')
                        }
                        className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md border border-border bg-surface-1 px-3 text-sm text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                      >
                        {t('fieldRuntime.relatedOpen')}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}

            {rows.length > RELATED_PREVIEW_COUNT ? (
              <button
                type="button"
                onClick={() => setExpanded((cur) => ({ ...cur, [c.layerKey]: !open }))}
                className="inline-flex h-10 items-center text-sm font-medium text-accent hover:underline"
              >
                {open
                  ? t('fieldRuntime.relatedSeeFewer')
                  : t('fieldRuntime.relatedSeeAll', { count: rows.length })}
              </button>
            ) : null}

            {onAdd ? (
              <button
                type="button"
                disabled={!child}
                onClick={() => {
                  if (child) onAdd(child, c);
                }}
                title={child ? undefined : t('fieldRuntime.relatedNotEditable')}
                className="inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-md border border-accent/40 bg-accent/10 px-3 text-base font-medium text-accent hover:bg-accent/15 disabled:opacity-50"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {again
                  ? t('fieldRuntime.relatedAddAnother', { name })
                  : t('fieldRuntime.relatedAddNamed', { name })}
              </button>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
