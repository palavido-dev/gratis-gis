// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { useT } from '@/lib/i18n/locale-context';

interface RefItem {
  id: string;
  title: string;
  type: string;
}

/** What a field rename did to the items that used the old name. */
export interface RenameReferences {
  updated: Array<RefItem & { changes: string[] }>;
  skipped: Array<RefItem & { reason: string }>;
  review: RefItem[];
  /** Items that use the layer which the person cannot see. */
  hidden?: number;
}

/** Joins the reports of several renames saved together. */
export function mergeRenameReferences(
  a: RenameReferences | null,
  b: RenameReferences,
): RenameReferences {
  if (!a) return b;
  const byId = <T extends RefItem>(xs: T[]) => [...new Map(xs.map((x) => [x.id, x])).values()];
  return {
    updated: byId([...a.updated, ...b.updated]),
    skipped: byId([...a.skipped, ...b.skipped]),
    review: byId([...a.review, ...b.review]),
    hidden: (a.hidden ?? 0) + (b.hidden ?? 0),
  };
}

function ItemList({ items }: { items: Array<RefItem & { reason?: string }> }) {
  return (
    <>
      {items.map((i, n) => (
        <span key={i.id}>
          {n > 0 ? ', ' : ''}
          <Link href={`/items/${i.id}`} className="underline" title={i.reason}>
            {i.title}
          </Link>
        </span>
      ))}
    </>
  );
}

/** Shown when the values moved but the other items could not be checked. */
export function RenameCheckFailed() {
  const t = useT();
  return (
    <div role="status" className="mb-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-xs text-ink-1">
      {t('v3Editor.renameFailed')}
    </div>
  );
}

/**
 * Says which saved items followed a rename and which still need a look.
 * Nothing shows when no other item used the field.
 */
export function RenameReport({ report }: { report: RenameReferences }) {
  const t = useT();
  if (report.updated.length === 0 && report.skipped.length === 0 && report.review.length === 0 && !report.hidden) {
    return null;
  }
  // The messages take a plain string; the links sit beside them.
  const line = (key: 'renameDone' | 'renameSkipped' | 'renameReview', items: Array<RefItem & { reason?: string }>) => {
    const [before, after] = t(`v3Editor.${key}`, { list: '\u0000' }).split('\u0000');
    return (
      <p key={key}>
        {before}
        <ItemList items={items} />
        {after}
      </p>
    );
  };
  return (
    <div
      role="status"
      className="mb-2 space-y-1 rounded-md border border-border bg-surface-2 px-3 py-2 text-xs text-ink-1"
    >
      {report.updated.length > 0 ? line('renameDone', report.updated) : null}
      {report.skipped.length > 0 ? line('renameSkipped', report.skipped) : null}
      {report.review.length > 0 ? line('renameReview', report.review) : null}
      {report.hidden ? <p>{t('v3Editor.renameHidden', { n: String(report.hidden) })}</p> : null}
    </div>
  );
}
