// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Users } from 'lucide-react';
import type { CollectorActions, CollectorRows, DataCollectionData } from '@gratis-gis/shared-types';
import { resolveCollectorAccess, resolveOwnEditWindow } from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import { patchCollectionData } from './patch-collection-data';
import { useLogicShareGuard } from '@/lib/logic-share-check';
import { SavedMark, useSavedFlash } from './saved-mark';

/** The stored value for "never": a collector cannot edit after submitting. */
const NEVER = 'none';
/** No limit, the default: the setting is left out of the stored data. */
const UNLIMITED = 'unlimited';

const PRESETS: Array<{ value: string; key: string }> = [
  { value: UNLIMITED, key: 'ownEditWindow.unlimited' },
  { value: NEVER, key: 'ownEditWindow.never' },
  { value: 'P1D', key: 'ownEditWindow.d1' },
  { value: 'P7D', key: 'ownEditWindow.d7' },
  { value: 'P30D', key: 'ownEditWindow.d30' },
  { value: 'P90D', key: 'ownEditWindow.d90' },
  { value: 'P1Y', key: 'ownEditWindow.y1' },
];

const ACTIONS: Array<{ value: CollectorActions; key: string }> = [
  { value: 'none', key: 'collectorAccess.actionsNone' },
  { value: 'add', key: 'collectorAccess.actionsAdd' },
  { value: 'add-edit', key: 'collectorAccess.actionsAddEdit' },
  { value: 'add-edit-delete', key: 'collectorAccess.actionsAddEditDelete' },
];

const ACTION_HINT: Record<CollectorActions, string> = {
  none: 'collectorAccess.actionsHintNone',
  add: 'collectorAccess.actionsHintAdd',
  'add-edit': 'collectorAccess.actionsHintAddEdit',
  'add-edit-delete': 'collectorAccess.actionsHintAddEditDelete',
};

const ROWS: Array<{ value: CollectorRows; key: string }> = [
  { value: 'all', key: 'collectorAccess.rowsAll' },
  { value: 'own', key: 'collectorAccess.rowsOwn' },
];

const SELECT_CLASS =
  'h-9 w-full max-w-md rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60';
const LABEL_CLASS = 'mb-1 block text-2xs font-medium uppercase tracking-wide text-muted';

/**
 * What the people a collection is shared with can do through it
 * (`DataCollectionData.collectorAccess`): add only, add and edit, or add,
 * edit and delete, on their own records or everyone's, and how long a
 * record can still be changed (`ownEditWindow`, #973). The server
 * enforces all three; this is only the setting.
 */
export function CollectorAccessPanel({
  itemId,
  data,
  canEdit,
  switchedOff = false,
  inherited = false,
  layersWaiting = 0,
  waitingLayers = [],
  hiddenLayers = 0,
  viewerIsOwner = false,
  layerList = null,
}: {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
  /** The server says collecting is off until the owner saves the settings again. */
  switchedOff?: boolean;
  /** Someone else chose these settings: the owner checks them once before the first change. */
  inherited?: boolean;
  /** Map layers added since the settings were last saved, closed to collectors until the owner saves. */
  layersWaiting?: number;
  /** The waiting layers by name, with the references a confirm sends back. */
  waitingLayers?: { ref: string; title: string }[];
  /** Waiting layers the viewer cannot open: counted, not named, and not offered for approval. */
  hiddenLayers?: number;
  viewerIsOwner?: boolean;
  /** The collection's layers and what crews can do on each, drawn under the settings that decide it. */
  layerList?: ReactNode;
}) {
  const t = useT();
  const logicGuard = useLogicShareGuard();
  const router = useRouter();
  const shownRefs = waitingLayers.map((l) => l.ref);
  const shownKey = shownRefs.join(',');
  const resolved = resolveCollectorAccess(data);
  const [actions, setActions] = useState<CollectorActions>(
    !resolved.canAdd
      ? 'none'
      : resolved.canDelete
        ? 'add-edit-delete'
        : resolved.canEdit
          ? 'add-edit'
          : 'add',
  );
  const [rows, setRows] = useState<CollectorRows>(resolved.rows);
  const stored = resolveOwnEditWindow(data);
  const [windowValue, setWindowValue] = useState<string>(
    stored === undefined ? UNLIMITED : stored === null ? NEVER : stored,
  );
  const [saving, setSaving] = useState(false);
  const [savedName, flash] = useSavedFlash();
  const [checked, setChecked] = useState(false);
  const [approved, setApproved] = useState(false);
  const needsCheck = inherited && !checked;
  // A new set of waiting layers (one added since the page was opened) asks for a fresh approval.
  useEffect(() => {
    setApproved(false);
  }, [shownKey, inherited]);
  const isPreset = PRESETS.some((p) => p.value === windowValue);
  // The two lower settings only matter when collectors can edit.
  const editOff = actions === 'add' || actions === 'none';

  async function save(
    patch: Parameters<typeof patchCollectionData>[1],
    revert: () => void,
    field = 'saved',
  ) {
    setSaving(true);
    try {
      const res = await patchCollectionData(itemId, patch, {
        confirmed: inherited && checked,
        layers: shownRefs,
      });
      if (!res.ok) {
        revert();
        toast.error(t('collectorAccess.saveFailed'));
        return;
      }
      flash(field);
      // Read the item again so the layer list and the note under Share follow the change.
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  // The owner looked the settings over and keeps them: saving them as they are takes the waiting layers in.
  async function approveAsIs() {
    setSaving(true);
    try {
      const res = await patchCollectionData(itemId, {}, { confirmed: true, layers: shownRefs });
      if (!res.ok) {
        toast.error(t('collectorAccess.saveFailed'));
        return;
      }
      setApproved(true);
      toast.success(t('collectorAccess.saved'));
      // Read the item again so a layer added since the page was opened shows as waiting at once.
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  async function changeAccess(next: { actions?: CollectorActions; rows?: CollectorRows }) {
    // Letting collectors add or edit opens the forms behind this collection to people.
    if (next.actions !== undefined && next.actions !== 'none' && !(await logicGuard.confirmBefore([itemId]))) return;
    const prevActions = actions;
    const prevRows = rows;
    const a = next.actions ?? actions;
    const r = next.rows ?? rows;
    setActions(a);
    setRows(r);
    // Send only the setting that changed, so a change someone else made to the other one is kept.
    void save(
      { collectorAccess: next.actions !== undefined ? { actions: a } : { rows: r } },
      () => {
        setActions(prevActions);
        setRows(prevRows);
      },
      next.actions !== undefined ? 'actions' : 'rows',
    );
  }

  function changeWindow(next: string) {
    const prev = windowValue;
    setWindowValue(next);
    void save(
      {
        ownEditWindow: next === UNLIMITED ? undefined : next === NEVER ? null : next,
      },
      () => setWindowValue(prev),
      'window',
    );
  }

  return (
    <section
      id="collector-access"
      aria-busy={saving}
      className="rounded-md border border-border bg-surface-1 p-4"
    >
      <h3 className="mb-1 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <Users className="h-3.5 w-3.5" />
        {t('collectorAccess.title')}
      </h3>
      {switchedOff && (
        <p role="status" className="mb-3 rounded-md border border-warn/40 bg-warn/10 p-2 text-xs">
          {t('collectorAccess.switchedOff')}
        </p>
      )}
      {layersWaiting > 0 && canEdit && !approved && (
        <p role="status" className="mb-3 rounded-md border border-warn/40 bg-warn/10 p-2 text-xs">
          {t(
            viewerIsOwner ? 'collectorAccess.layersWaitingOwner' : 'collectorAccess.layersWaiting',
            { count: layersWaiting },
          )}
        </p>
      )}
      {inherited && canEdit && !approved && (
        <div role="status" className="mb-3 rounded-md border border-warn/40 bg-warn/10 p-2 text-xs">
          <p>{t('collectorAccess.inheritedNote')}</p>
          {needsCheck && (
            <button
              type="button"
              onClick={() => setChecked(true)}
              className="mt-2 rounded-md border border-border bg-surface-1 px-2 py-1 text-xs font-medium hover:bg-surface-2"
            >
              {t('collectorAccess.inheritedConfirm')}
            </button>
          )}
        </div>
      )}
      {viewerIsOwner && canEdit && !approved && waitingLayers.length > 0 && (
        <p className="mb-2 text-xs">
          {t('collectorAccess.willOpen', { names: waitingLayers.map((l) => l.title).join(', ') })}
        </p>
      )}
      {viewerIsOwner && canEdit && !approved && hiddenLayers > 0 && (
        <p className="mb-2 text-xs">{t('collectorAccess.hiddenLayers', { count: hiddenLayers })}</p>
      )}
      {viewerIsOwner && canEdit && !needsCheck && !approved && (inherited || layersWaiting > 0) && (
        <button
          type="button"
          onClick={() => void approveAsIs()}
          disabled={saving}
          className="mb-3 rounded-md border border-border bg-surface-1 px-2 py-1 text-xs font-medium hover:bg-surface-2 disabled:opacity-50"
        >
          {t('collectorAccess.approveAsIs')}
        </button>
      )}
      <p className="mb-3 text-xs text-muted">{t('collectorAccess.intro')}</p>
      <div className="space-y-3">
        <div>
          <label htmlFor="collector-actions" className={LABEL_CLASS}>
            {t('collectorAccess.actionsLabel')}
            <SavedMark show={savedName === 'actions'} />
          </label>
          <select
            id="collector-actions"
            value={actions}
            disabled={!canEdit || needsCheck || saving}
            onChange={(e) => changeAccess({ actions: e.target.value as CollectorActions })}
            className={SELECT_CLASS}
          >
            {ACTIONS.map((a) => (
              <option key={a.value} value={a.value}>
                {t(a.key)}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-muted">{t(ACTION_HINT[actions])}</p>
        </div>
        {editOff ? null : (
          <>
            <div>
              <label htmlFor="collector-rows" className={LABEL_CLASS}>
                {t('collectorAccess.rowsLabel')}
                <SavedMark show={savedName === 'rows'} />
              </label>
              <select
                id="collector-rows"
                value={rows}
                disabled={!canEdit || needsCheck || saving}
                onChange={(e) => changeAccess({ rows: e.target.value as CollectorRows })}
                className={SELECT_CLASS}
              >
                {ROWS.map((r) => (
                  <option key={r.value} value={r.value}>
                    {t(r.key)}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-muted">
                {t(rows === 'own' ? 'collectorAccess.rowsHintOwn' : 'collectorAccess.rowsHintAll')}
              </p>
            </div>
            <div>
              <label htmlFor="own-edit-window" className={LABEL_CLASS}>
                {t('collectorAccess.windowLabel')}
                <SavedMark show={savedName === 'window'} />
              </label>
              <select
                id="own-edit-window"
                value={windowValue}
                disabled={!canEdit || needsCheck || saving}
                onChange={(e) => changeWindow(e.target.value)}
                className={SELECT_CLASS}
              >
                {PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {t(p.key)}
                  </option>
                ))}
                {isPreset ? null : (
                  <option value={windowValue}>
                    {t('ownEditWindow.custom', { value: windowValue })}
                  </option>
                )}
              </select>
              <p className="mt-1 text-xs text-muted">{t('collectorAccess.windowHint')}</p>
            </div>
          </>
        )}
      </div>
      {layerList}
    </section>
  );
}
