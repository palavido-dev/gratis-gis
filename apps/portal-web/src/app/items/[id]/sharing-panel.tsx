// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  Building2,
  Check,
  Globe2,
  Loader2,
  Lock,
  MapPin,
  Trash2,
  Users as UsersIcon,
  User as UserIcon,
} from 'lucide-react';
import { itemTypeTakesEditShare } from '@gratis-gis/shared-types';
import type {
  Group,
  ItemAccess,
  ItemShare,
  ItemType,
  SharePermission,
} from '@gratis-gis/shared-types';
import {
  PrincipalPicker,
  type PrincipalOption,
} from '@/components/principal-picker';
import { ShareExpiryPicker } from '@/components/share-expiry-picker';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  ShareGeoLimitDialog,
  type BoundaryOption,
  type ShareGeoLimitSave,
} from './share-geo-limit-dialog';
import {
  loadEditorDependencyChain,
  type EditorDependencyNode,
} from '@/lib/editor-dependencies';
import {
  fetchPrincipalAccess,
  hasAccess as answerHasAccess,
  withGrant,
  type AccessAnswers,
} from '@/lib/principal-access';
import { getItemTypeLabel } from '@/lib/item-type-icon';
import { useConfirm } from '@/components/dialog-provider';
import type { LogicWarning } from './logic-share-warning';
import { ItemAccessMatrix } from '@/components/item-access-matrix';
import { PublicCascadeDialog } from '@/components/public-cascade-dialog';
import { PublicCascadeRevertDialog } from '@/components/public-cascade-revert-dialog';
import { useT } from '@/lib/i18n/locale-context';
import type { CollectionNote } from './data-collection/collection-note';

const COLLECTION_WHAT: Record<Exclude<CollectionNote['what'], 'none'>, string> = {
  add: 'sharing.collectionWhatAdd',
  addEdit: 'sharing.collectionWhatAddEdit',
  addEditDelete: 'sharing.collectionWhatAddEditDelete',
  addEditOwn: 'sharing.collectionWhatAddEditOwn',
  addEditDeleteOwn: 'sharing.collectionWhatAddEditDeleteOwn',
};
const COLLECTION_WHERE: Record<CollectionNote['where'], string> = {
  marked: 'sharing.collectionWhereMarked',
  used: 'sharing.collectionWhereUsed',
  forms: 'sharing.collectionWhereForms',
};
import { parseApiError } from '@/lib/api-error';

interface Props {
  itemId: string;
  /**
   * Item title. Used as the parent label in the public-cascade
   * prompt that fires when the access tier flips to / from
   * public, mirroring the items-list sharing pill (#310 / #334).
   */
  itemTitle: string;
  /**
   * Item type. Composite types (today: editor) trigger a
   * dependency-access pre-check before each share is created --
   * sharing an editor without granting view on its referenced map
   * + target data_layers leaves the sharee staring at a broken
   * runtime. The pre-check refuses to proceed silently; the
   * author either cancels the share or grants view on every
   * missing dependency. Non-composite types skip the check.
   */
  itemType: ItemType;
  initialAccess: ItemAccess;
  initialShares: ItemShare[];
  groups: Pick<Group, 'id' | 'title'>[];
  /**
   * #80: tier-level geo limits. Optional pointers to a geo_boundary
   * item that clips reads at the public / org access tier. Distinct
   * from per-share geoLimit (those live on individual ItemShare
   * rows further down the page). The picker only renders when the
   * matching tier is currently selected.
   */
  initialPublicGeoBoundaryId?: string | null;
  initialOrgGeoBoundaryId?: string | null;
  /**
   * #80: list of geo_boundary items in the org for the picker
   * dropdown. Loaded once by the parent page; the SharingPanel
   * passes them through unchanged. Empty array is fine -- the
   * picker shows a "(none, no boundaries available)" hint.
   */
  geoBoundaryItems?: Array<{ id: string; title: string }>;
  /**
   * Name or slug of the owning org; used to label the "everyone in your org"
   * visibility option. Pass 'Your organization' as a safe default.
   */
  orgLabel?: string;
  /** For a data collection: what its saved collector setting lets crews do. Decides the note under the picker. */
  collectionNote?: CollectionNote | undefined;
  /** Forms behind this item with imported survey logic that does nothing yet. Asks before the item is shared. */
  logicWarnings?: LogicWarning[] | undefined;
}

/**
 * Owner-only sharing controls. Lists current ItemShare rows, lets the owner
 * add a share to a group or a specific user (by user id for now; a user
 * picker component will replace the raw input once /api/users/search exists)
 * and remove existing shares.
 *
 * Mutations go through /api/items/:id/share (POST/DELETE). The page is a
 * server component, so after each mutation we call router.refresh() to
 * re-fetch the server-rendered shares list.
 */
type RowSaveState = 'idle' | 'saving' | 'saved' | 'error';

export function SharingPanel({
  itemId,
  itemTitle,
  itemType,
  initialAccess,
  initialShares,
  groups,
  initialPublicGeoBoundaryId = null,
  initialOrgGeoBoundaryId = null,
  geoBoundaryItems = [],
  orgLabel = 'Your organization',
  collectionNote,
  logicWarnings,
}: Props) {
  const t = useT();
  const confirmDialog = useConfirm();
  const logicAsked = useRef(false);

  /**
   * Imported survey logic that does nothing yet is the author's to know about before people can open the
   * form. Asked once while this page is open; it stops asking when the pieces are written or marked handled.
   */
  async function okToShare(): Promise<boolean> {
    if (!logicWarnings || logicWarnings.length === 0 || logicAsked.current) return true;
    const count = logicWarnings.reduce((n, w) => n + w.count, 0);
    const ok = await confirmDialog({
      title: t('sharing.logicWarning.title'),
      message: t('sharing.logicWarning.message', { count, forms: logicWarnings.map((w) => w.title).join(', ') }),
      confirmLabel: t('sharing.logicWarning.confirm'),
      cancelLabel: t('sharing.logicWarning.cancel'),
      variant: 'default',
    });
    if (ok) logicAsked.current = true;
    return ok;
  }
  const router = useRouter();
  const [access, setAccess] = useState<ItemAccess>(initialAccess);
  const [accessSaveState, setAccessSaveState] = useState<RowSaveState>('idle');
  // #80: tier-level boundary state. Each tier owns its own boundary;
  // switching access does not auto-clear the OTHER tier's boundary so
  // toggling Public -> Org -> Public preserves both selections.
  const [publicBoundaryId, setPublicBoundaryId] = useState<string | null>(
    initialPublicGeoBoundaryId,
  );
  const [orgBoundaryId, setOrgBoundaryId] = useState<string | null>(
    initialOrgGeoBoundaryId,
  );
  const [boundarySaveState, setBoundarySaveState] = useState<RowSaveState>('idle');
  const [shares, setShares] = useState(initialShares);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // #310 / #334: cascade prompts on access transitions to / from
  // public. The items-list sharing pill (item-sharing-indicator)
  // already wires these; this panel is the other entry point for
  // changing visibility from the item detail page, and prior to
  // this it silently flipped without prompting -- so a public map
  // referencing a private data_layer would render broken to
  // anonymous viewers with no warning. Same self-dismiss pattern
  // as the indicator: dialog mounts unconditionally and decides
  // whether to render based on its own dependency walk.
  const [cascadeOpen, setCascadeOpen] = useState(false);
  const [revertOpen, setRevertOpen] = useState(false);
  const [revertTarget, setRevertTarget] = useState<ItemAccess>('org');
  // #84: pre-public tier so the cascade dialog's Cancel button can
  // flip back to where we were if the author changes their mind
  // after seeing the dependency list.
  const [preCascadeAccess, setPreCascadeAccess] =
    useState<ItemAccess>('private');

  async function updateAccess(next: ItemAccess) {
    if (next === access) return;
    if (next !== 'private' && !(await okToShare())) return;
    const prev = access;
    setAccess(next); // optimistic
    setAccessSaveState('saving');
    const res = await fetchOrNull(`/api/portal/items/${itemId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ access: next }),
    });
    if (!res || !res.ok) {
      setAccess(prev); // revert
      setAccessSaveState('error');
      setError(res ? await parseApiError(res, 'Visibility update failed') : t('sharing.networkError'));
      return;
    }
    setAccessSaveState('saved');
    setTimeout(
      () =>
        setAccessSaveState((s) => (s === 'saved' ? 'idle' : s)),
      1500,
    );
    // Cascade prompts mirror item-sharing-indicator's logic. Only
    // trigger on transitions, not no-ops; the dialog itself
    // self-dismisses if there are no candidate items to flip.
    if (next === 'public' && prev !== 'public') {
      // Capture the previous tier so the dialog's Cancel can revert
      // (#84). Different from `prev` above because that's used for
      // the local optimistic-revert; this is for the deferred user
      // decision that may arrive seconds later after they read the
      // dep list.
      setPreCascadeAccess(prev);
      setCascadeOpen(true);
    }
    if (prev === 'public' && next !== 'public') {
      setRevertTarget(next);
      setRevertOpen(true);
    }
    startTransition(() => router.refresh());
  }

  /**
   * #80: tier-level boundary save. `tier` selects which column to
   * update; passing null clears the boundary so the tier becomes
   * unrestricted again. Optimistic + revert on failure, same shape
   * as updateAccess. The PATCH body is shaped so an honest typo
   * doesn't accidentally clear the OTHER tier (only the named field
   * is included).
   */
  async function updateBoundary(
    tier: 'public' | 'org',
    next: string | null,
  ) {
    setError(null);
    const prev = tier === 'public' ? publicBoundaryId : orgBoundaryId;
    if (prev === next) return;
    if (tier === 'public') setPublicBoundaryId(next);
    else setOrgBoundaryId(next);
    setBoundarySaveState('saving');
    const body =
      tier === 'public'
        ? { publicGeoBoundaryId: next }
        : { orgGeoBoundaryId: next };
    const res = await fetchOrNull(`/api/portal/items/${itemId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res || !res.ok) {
      if (tier === 'public') setPublicBoundaryId(prev);
      else setOrgBoundaryId(prev);
      setBoundarySaveState('error');
      setError(res ? await parseApiError(res, 'Boundary update failed') : t('sharing.networkError'));
      return;
    }
    setBoundarySaveState('saved');
    setTimeout(
      () => setBoundarySaveState((s) => (s === 'saved' ? 'idle' : s)),
      1500,
    );
    startTransition(() => router.refresh());
  }

  // Per-row save state, keyed by "<principalType>:<principalId>".
  // Lets us show a spinner / check next to exactly the row being saved,
  // so the rest of the list doesn't flicker on a single-row edit.
  const [rowState, setRowState] = useState<Record<string, RowSaveState>>({});

  // Editors and data collections are checked against what they need to open (see editor-dependencies.ts).
  const auditsDependencies =
    itemType === 'editor' || itemType === 'data_collection';
  const dependencyOpts = { mapOnly: itemType === 'data_collection' };
  const subject = itemType === 'data_collection' ? 'collection' : 'editor';

  const [mode, setMode] = useState<'group' | 'user'>('group');
  const [permission, setPermission] = useState<SharePermission>('view');

  // Editor share-time hard prompt (#editor sharing slice 2). When
  // an editor item is being shared, we first audit the principal
  // against the editor's full dependency chain (referenced map +
  // basemap + map's layers + target data_layers). If any
  // dependency is invisible to the principal, a confirm modal
  // forces the author to either cancel the share or grant view on
  // every missing dependency. Skipping the gap is intentionally
  // not an option: a missing dep means the runtime breaks for
  // that user, and a silent broken share is worse than a clear
  // refusal at share time.
  //
  // The dep chain is fetched lazily on the first editor share
  // attempt and memoized; subsequent shares in the same session
  // reuse it. depCacheRef stores both the chain and the in-flight
  // promise so a rapid double-pick doesn't race.
  const [pendingShare, setPendingShare] = useState<{
    principalType: 'user' | 'group';
    principalId: string;
    principalName: string;
    missing: EditorDependencyNode[];
  } | null>(null);
  const [confirmingShare, setConfirmingShare] = useState(false);
  const depChainRef = useRef<{
    promise: Promise<EditorDependencyNode[]> | null;
    chain: EditorDependencyNode[] | null;
  }>({ promise: null, chain: null });
  const [auditingPrincipal, setAuditingPrincipal] = useState<string | null>(
    null,
  );

  // Editor sharing slice 3. Mounts the ItemAccessMatrix to audit
  // pre-existing shares that were created before slice 2 (or
  // before a target was added to the editor). depChainSnapshot is
  // the materialized chain used by the matrix; we keep it in
  // state separately from depChainRef.current.chain so React re-
  // renders when the chain refreshes after a grant. Memberships
  // are batch-loaded for every user principal on the editor's
  // share list when the surface mounts.
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [depChainSnapshot, setDepChainSnapshot] = useState<
    EditorDependencyNode[] | null
  >(null);
  // Server answers to "can this sharee read that dependency". Item
  // reads no longer carry other items' share rosters, so the panel
  // cannot work this out from share rows itself.
  const [depAccess, setDepAccess] = useState<AccessAnswers>({});
  const [matrixPrincipalNames, setMatrixPrincipalNames] = useState<
    Record<string, string>
  >({});

  const keyOf = (s: Pick<ItemShare, 'principalType' | 'principalId'>) =>
    `${s.principalType}:${s.principalId}`;

  // Quick lookup sets so the picker can grey out already-shared principals.
  const sharedGroupIds = useMemo(
    () =>
      new Set(
        shares.filter((s) => s.principalType === 'group').map((s) => s.principalId),
      ),
    [shares],
  );
  const sharedUserIds = useMemo(
    () =>
      new Set(
        shares.filter((s) => s.principalType === 'user').map((s) => s.principalId),
      ),
    [shares],
  );

  // Resolve display names for every user principal already in the
  // shares list. Group names come from the `groups` prop the parent
  // hands us, but user names aren't pre-loaded anywhere: without
  // this the row just showed a truncated UUID. Fetched via the same
  // /users?ids= batch endpoint the access matrix uses.
  const [userNames, setUserNames] = useState<Record<string, string>>({});
  const userIdsKey = useMemo(
    () =>
      Array.from(sharedUserIds).sort().join(','),
    [sharedUserIds],
  );
  useEffect(() => {
    if (sharedUserIds.size === 0) return;
    const missing = Array.from(sharedUserIds).filter((id) => !userNames[id]);
    if (missing.length === 0) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(
          `/api/portal/users?ids=${encodeURIComponent(missing.join(','))}`,
        );
        if (!r.ok) return;
        const rows = (await r.json()) as Array<{
          id: string;
          username: string;
          fullName: string | null;
        }>;
        if (cancelled) return;
        setUserNames((prev) => {
          const next = { ...prev };
          for (const u of rows) {
            next[u.id] = u.fullName || u.username;
          }
          return next;
        });
      } catch {
        /* non-fatal: row falls back to short id */
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userIdsKey]);

  // Editor-only: load the dependency chain + group memberships +
  // user names for every principal already on the editor's share
  // list. Drives the inline gap-badge and the ItemAccessMatrix
  // surface (slice 3). Re-runs whenever the editor's share list
  // changes so a freshly-added share's gap state shows up
  // immediately without a full page refresh.
  const userPrincipalKey = useMemo(
    () =>
      shares
        .filter((s) => s.principalType === 'user')
        .map((s) => s.principalId)
        .sort()
        .join(','),
    [shares],
  );
  // Every principal, groups included. The chain's own share lists
  // change when "Share + grant" grants a group view on the
  // dependencies, so keying the reload on user ids alone left the gap
  // badge counting gaps that had just been closed.
  const allPrincipalKey = useMemo(
    () =>
      shares
        .map((s) => `${s.principalType}:${s.principalId}`)
        .sort()
        .join(','),
    [shares],
  );
  useEffect(() => {
    if (!auditsDependencies) return;
    let cancelled = false;
    (async () => {
      try {
        const { nodes } = await loadEditorDependencyChain(
          itemId,
          dependencyOpts,
        );
        if (cancelled) return;
        depChainRef.current.chain = nodes;
        const answers = await fetchPrincipalAccess(
          nodes.map((n) => n.id),
          shares.map((s) => ({
            type: s.principalType as 'user' | 'group',
            id: s.principalId,
          })),
        );
        if (cancelled) return;
        setDepAccess(answers);
        setDepChainSnapshot(nodes);
      } catch {
        /* non-fatal: badge won't render but the panel still works */
      }
      const userIds = userPrincipalKey
        ? userPrincipalKey.split(',').filter(Boolean)
        : [];
      if (userIds.length > 0) {
        try {
          const r = await fetch(
            `/api/portal/users?ids=${encodeURIComponent(userIds.join(','))}`,
          );
          if (r.ok && !cancelled) {
            const rows = (await r.json()) as Array<{
              id: string;
              username: string;
              fullName: string | null;
            }>;
            const names: Record<string, string> = {};
            for (const u of rows) {
              names[u.id] = u.fullName || u.username;
            }
            setMatrixPrincipalNames((prev) => ({ ...prev, ...names }));
          }
        } catch {
          /* non-fatal: names fall back to short ids */
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // `shares` is read through allPrincipalKey, which changes exactly
    // when the principal list does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemId, itemType, userPrincipalKey, allPrincipalKey]);

  // Pre-built principal list for the matrix. One row per share on
  // the editor; the principal's display name comes from
  // matrixPrincipalNames (users) or the groups prop (groups).
  // Self-shares are filtered out of the matrix the same way
  // ItemSharingIndicator filters them: nothing to grant to
  // yourself.
  const matrixPrincipals = useMemo(() => {
    return shares.map((s) => {
      const fallback = `${s.principalType} ${s.principalId.slice(0, 8)}`;
      let name: string;
      if (s.principalType === 'user') {
        name = matrixPrincipalNames[s.principalId] ?? fallback;
      } else {
        name =
          groups.find((g) => g.id === s.principalId)?.title ?? fallback;
      }
      return {
        type: s.principalType as 'user' | 'group',
        id: s.principalId,
        name,
      };
    });
  }, [shares, matrixPrincipalNames, groups]);

  // hasAccess closure for the matrix. Memoized so the matrix's
  // own useMemo of `gaps` doesn't churn on unrelated re-renders.
  const matrixHasAccess = useCallback(
    (depItemId: string, principal: { type: 'user' | 'group'; id: string }) => {
      const node = depChainSnapshot?.find((n) => n.id === depItemId);
      if (!node) return true; // unknown dep: no badge, no fix
      return answerHasAccess(depAccess, depItemId, principal);
    },
    [depChainSnapshot, depAccess],
  );

  // Total open gaps. Drives the inline badge above the share list
  // ("3 sharees can't see all dependencies") and the prompt to
  // open the matrix.
  const dependencyGapCount = useMemo(() => {
    if (!depChainSnapshot || matrixPrincipals.length === 0) return 0;
    let total = 0;
    for (const dep of depChainSnapshot) {
      for (const p of matrixPrincipals) {
        if (!answerHasAccess(depAccess, dep.id, p)) total += 1;
      }
    }
    return total;
  }, [depChainSnapshot, matrixPrincipals, depAccess]);

  // Grant view permission on a dependency item. Used by the
  // ItemAccessMatrix's per-cell + bulk-grant actions. On success
  // we mark the pair as granted so the cell flips to ✓ without
  // asking the server again.
  const grantDependencyAccess = useCallback(
    async (
      depItemId: string,
      principal: { type: 'user' | 'group'; id: string; name: string },
    ) => {
      const res = await fetch(`/api/portal/items/${depItemId}/share`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          principalType: principal.type,
          principalId: principal.id,
          permission: 'view',
        }),
      });
      if (!res.ok) {
        throw new Error(
          `${res.status} ${(await res.text()) || 'grant failed'}`,
        );
      }
      setDepAccess((prev) => withGrant(prev, depItemId, principal));
    },
    [],
  );

  async function updateSharePermission(
    share: ItemShare,
    nextPermission: SharePermission,
  ) {
    if (nextPermission === share.permission) return;
    const k = keyOf(share);
    setRowState((m) => ({ ...m, [k]: 'saving' }));
    // Optimistic update so the dropdown stays on the new value while the
    // request is in flight; we revert if it fails.
    setShares((cur) =>
      cur.map((s) =>
        keyOf(s) === k ? { ...s, permission: nextPermission } : s,
      ),
    );
    const res = await fetchOrNull(`/api/portal/items/${itemId}/share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        principalType: share.principalType,
        principalId: share.principalId,
        permission: nextPermission,
      }),
    });
    if (!res || !res.ok) {
      setRowState((m) => ({ ...m, [k]: 'error' }));
      // Revert optimistic change
      setShares((cur) =>
        cur.map((s) =>
          keyOf(s) === k ? { ...s, permission: share.permission } : s,
        ),
      );
      setError(res ? await parseApiError(res, 'Update failed') : t('sharing.networkError'));
      return;
    }
    setRowState((m) => ({ ...m, [k]: 'saved' }));
    // Fade the saved indicator after a moment.
    setTimeout(
      () => setRowState((m) => (m[k] === 'saved' ? { ...m, [k]: 'idle' } : m)),
      1500,
    );
    startTransition(() => router.refresh());
  }

  /**
   * Set / clear a share's expires_at (#84). Same optimistic-update
   * pattern. Pass null to clear, an ISO date string to set. After
   * the timestamp the share is filtered out at request time and
   * eventually swept by housekeeping cron.
   */
  async function updateShareExpiry(
    share: ItemShare,
    nextExpiresAt: string | null,
  ) {
    const current =
      (share as ItemShare & { expiresAt?: string | null }).expiresAt ?? null;
    if (nextExpiresAt === current) return;
    const k = keyOf(share);
    setRowState((m) => ({ ...m, [k]: 'saving' }));
    setShares((cur) =>
      cur.map((s) =>
        keyOf(s) === k
          ? ({ ...s, expiresAt: nextExpiresAt } as ItemShare)
          : s,
      ),
    );
    const res = await fetchOrNull(`/api/portal/items/${itemId}/share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        principalType: share.principalType,
        principalId: share.principalId,
        permission: share.permission,
        expiresAt: nextExpiresAt,
      }),
    });
    if (!res || !res.ok) {
      setRowState((m) => ({ ...m, [k]: 'error' }));
      setShares((cur) =>
        cur.map((s) =>
          keyOf(s) === k
            ? ({ ...s, expiresAt: current } as ItemShare)
            : s,
        ),
      );
      setError(res ? await parseApiError(res, 'Update failed') : t('sharing.networkError'));
      return;
    }
    setRowState((m) => ({ ...m, [k]: 'saved' }));
    setTimeout(
      () => setRowState((m) => (m[k] === 'saved' ? { ...m, [k]: 'idle' } : m)),
      1500,
    );
    startTransition(() => router.refresh());
  }

  /**
   * Toggle a share between rowScope='all' and rowScope='own' (#40).
   * Same optimistic-update + revert-on-failure pattern as
   * updateSharePermission. The server's effectiveRowScope helper
   * respects this column for non-owner / non-admin callers.
   */
  async function updateShareRowScope(
    share: ItemShare,
    nextRowScope: 'all' | 'own',
  ) {
    const current =
      (share as ItemShare & { rowScope?: 'all' | 'own' }).rowScope ?? 'all';
    if (nextRowScope === current) return;
    const k = keyOf(share);
    setRowState((m) => ({ ...m, [k]: 'saving' }));
    setShares((cur) =>
      cur.map((s) =>
        keyOf(s) === k
          ? ({ ...s, rowScope: nextRowScope } as ItemShare)
          : s,
      ),
    );
    const res = await fetchOrNull(`/api/portal/items/${itemId}/share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        principalType: share.principalType,
        principalId: share.principalId,
        permission: share.permission,
        rowScope: nextRowScope,
      }),
    });
    if (!res || !res.ok) {
      setRowState((m) => ({ ...m, [k]: 'error' }));
      setShares((cur) =>
        cur.map((s) =>
          keyOf(s) === k
            ? ({ ...s, rowScope: current } as ItemShare)
            : s,
        ),
      );
      setError(res ? await parseApiError(res, 'Update failed') : t('sharing.networkError'));
      return;
    }
    setRowState((m) => ({ ...m, [k]: 'saved' }));
    setTimeout(
      () => setRowState((m) => (m[k] === 'saved' ? { ...m, [k]: 'idle' } : m)),
      1500,
    );
    startTransition(() => router.refresh());
  }

  // Per-share geo-limit editor dialog state. `editingGeoLimit` is the
  // share currently open in the restrict-to-area dialog (null when
  // the dialog is closed). `geoLimitSaving` gates the save button
  // while the POST is in flight.
  const [editingGeoLimit, setEditingGeoLimit] = useState<ItemShare | null>(
    null,
  );
  const [geoLimitSaving, setGeoLimitSaving] = useState(false);

  // Org's geo_boundary item library, populated lazily the first time
  // the dialog opens. Lets the admin pick a curated boundary instead
  // of pasting GeoJSON. Empty array is the default and renders an
  // appropriate "no boundaries" hint inside the dialog.
  const [boundaries, setBoundaries] = useState<BoundaryOption[]>([]);
  const [boundariesLoaded, setBoundariesLoaded] = useState(false);

  useEffect(() => {
    if (editingGeoLimit && !boundariesLoaded) {
      void (async () => {
        try {
          const res = await fetch('/api/portal/items?type=geo_boundary');
          if (!res.ok) return;
          const items = (await res.json()) as Array<{
            id: string;
            title: string;
          }>;
          setBoundaries(
            items.map((i) => ({ id: i.id, title: i.title })),
          );
        } finally {
          setBoundariesLoaded(true);
        }
      })();
    }
  }, [editingGeoLimit, boundariesLoaded]);

  async function saveGeoLimit(
    share: ItemShare,
    next: ShareGeoLimitSave,
  ) {
    setError(null);
    setGeoLimitSaving(true);
    try {
      // The share endpoint is idempotent on (itemId, principalType,
      // principalId), so re-POSTing with the existing permission and
      // the new clip values updates only those columns. Null on either
      // field clears it; the API enforces mutual exclusivity.
      const res = await fetch(`/api/portal/items/${itemId}/share`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          principalType: share.principalType,
          principalId: share.principalId,
          permission: share.permission,
          geoLimit: next.geoLimit,
          geoBoundaryId: next.geoBoundaryId,
        }),
      });
      if (!res.ok) {
        setError(await parseApiError(res, 'Could not save restriction'));
        return;
      }
      const updated: ItemShare = await res.json();
      setShares((cur) =>
        cur.map((s) =>
          s.principalType === updated.principalType &&
          s.principalId === updated.principalId
            ? updated
            : s,
        ),
      );
      setEditingGeoLimit(null);
      startTransition(() => router.refresh());
    } finally {
      setGeoLimitSaving(false);
    }
  }

  async function addShare(
    principalType: 'group' | 'user',
    principalId: string,
  ) {
    setError(null);
    const res = await fetch(`/api/portal/items/${itemId}/share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ principalType, principalId, permission }),
    });
    if (!res.ok) {
      setError(await parseApiError(res, 'Share failed'));
      return;
    }
    const added: ItemShare = await res.json();
    setShares((cur) => {
      const filtered = cur.filter(
        (s) =>
          !(
            s.principalType === added.principalType &&
            s.principalId === added.principalId
          ),
      );
      return [...filtered, added];
    });
    startTransition(() => router.refresh());
  }

  /** Lazily fetch + cache the editor's full dependency chain. */
  async function loadDependencyChainCached(): Promise<
    EditorDependencyNode[]
  > {
    if (depChainRef.current.chain) return depChainRef.current.chain;
    if (depChainRef.current.promise) return depChainRef.current.promise;
    const p = (async () => {
      const { nodes } = await loadEditorDependencyChain(
        itemId,
        dependencyOpts,
      );
      depChainRef.current.chain = nodes;
      depChainRef.current.promise = null;
      return nodes;
    })();
    depChainRef.current.promise = p;
    return p;
  }

  /**
   * Pre-share dependency audit for editor items. Asks the server
   * whether the principal can read each item in the chain, and
   * either:
   *   - opens the hard-prompt modal when there are gaps, or
   *   - falls through to addShare() when the principal already
   *     has access to every dependency.
   * Non-editor item types skip the audit entirely.
   *
   * The modal does not let the author "skip" gaps because a
   * skipped gap means a broken runtime for the sharee. Two
   * choices, no third path: cancel, or grant view on every
   * missing dep and proceed.
   */
  async function intentShare(
    principalType: 'group' | 'user',
    principalId: string,
    principalName: string,
  ) {
    setError(null);
    if (!(await okToShare())) return;
    if (!auditsDependencies) {
      void addShare(principalType, principalId);
      return;
    }
    const principalKey = `${principalType}:${principalId}`;
    setAuditingPrincipal(principalKey);
    try {
      const chain = await loadDependencyChainCached();
      if (chain.length === 0) {
        await addShare(principalType, principalId);
        return;
      }
      const principal = { type: principalType, id: principalId };
      const answers = await fetchPrincipalAccess(
        chain.map((n) => n.id),
        [principal],
      );
      const missing = chain.filter(
        (n) => !answerHasAccess(answers, n.id, principal),
      );
      if (missing.length === 0) {
        await addShare(principalType, principalId);
        return;
      }
      setPendingShare({ principalType, principalId, principalName, missing });
    } catch (err) {
      const why =
        err instanceof Error
          ? `Dependency audit failed: ${err.message}`
          : 'Dependency audit failed.';
      if (itemType === 'data_collection') {
        // A collection used to share without this check, so a check that cannot run does not stop the share.
        await addShare(principalType, principalId);
        setError(`${why} Shared anyway; check that they can open the collection's map.`);
      } else {
        setError(why);
      }
    } finally {
      setAuditingPrincipal(null);
    }
  }

  /**
   * "Share + grant view on missing items" path of the hard
   * prompt. Issues a view-share POST against each missing
   * dependency, then calls addShare on the editor. Done in
   * sequence (not parallel) so a downstream failure on one
   * dep grant surfaces a usable error rather than a partial
   * orchestration. The dep cache is invalidated on success
   * because subsequent gap audits should see the freshly-
   * granted shares.
   */
  async function confirmGrantAndShare() {
    if (!pendingShare) return;
    setConfirmingShare(true);
    setError(null);
    try {
      for (const dep of pendingShare.missing.filter(
        (n) => n.canAdmin !== false,
      )) {
        const res = await fetch(`/api/portal/items/${dep.id}/share`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            principalType: pendingShare.principalType,
            principalId: pendingShare.principalId,
            permission: 'view',
          }),
        });
        if (!res.ok) {
          throw new Error(
            await parseApiError(res, `Grant on "${dep.title}" failed`),
          );
        }
      }
      await addShare(
        pendingShare.principalType,
        pendingShare.principalId,
      );
      depChainRef.current = { promise: null, chain: null };
      setPendingShare(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Grant or share failed.',
      );
    } finally {
      setConfirmingShare(false);
    }
  }

  // A collection open to the whole organization (or everyone) is read by people with no share of their own, so its
  // map, basemap and forms have to be open to that tier too, or the phones cannot open it.
  const tierGaps =
    itemType === 'data_collection' && depChainSnapshot && access !== 'private'
      ? depChainSnapshot.filter((n) =>
          access === 'public' ? n.access !== 'public' : n.access === 'private',
        )
      : [];
  const [openingTier, setOpeningTier] = useState(false);

  /** The owner's click: open each of those items (that they may share) to the organization. */
  async function openGapsToOrganization() {
    setOpeningTier(true);
    setError(null);
    const done = new Set<string>();
    try {
      for (const n of tierGaps.filter((g) => g.canAdmin !== false)) {
        const res = await fetchOrNull(`/api/portal/items/${n.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ access: 'org' }),
        });
        if (!res || !res.ok) {
          setError(
            res
              ? await parseApiError(res, `Could not open "${n.title}"`)
              : t('sharing.networkError'),
          );
          break;
        }
        done.add(n.id);
      }
    } finally {
      if (done.size > 0) {
        setDepChainSnapshot((cur) =>
          cur
            ? cur.map((n) =>
                done.has(n.id) ? { ...n, access: 'org' as const } : n,
              )
            : cur,
        );
        depChainRef.current = { promise: null, chain: null };
      }
      setOpeningTier(false);
    }
  }

  /** Share the item itself and leave the missing dependencies alone (what the owner cannot or does not want to grant). */
  async function shareWithoutGrants() {
    if (!pendingShare) return;
    setConfirmingShare(true);
    try {
      await addShare(pendingShare.principalType, pendingShare.principalId);
      setPendingShare(null);
    } finally {
      setConfirmingShare(false);
    }
  }

  // Group search: purely client-side against the already-loaded list.
  const searchGroups = useCallback(
    (q: string): PrincipalOption[] => {
      const needle = q.trim().toLowerCase();
      const base = needle
        ? groups.filter((g) => g.title.toLowerCase().includes(needle))
        : groups;
      return base.map((g) => {
        const already = sharedGroupIds.has(g.id);
        const opt: PrincipalOption = { id: g.id, title: g.title };
        if (already) {
          opt.disabled = true;
          opt.disabledReason = 'already shared';
        }
        return opt;
      });
    },
    [groups, sharedGroupIds],
  );

  // User search: hits the org-scoped /api/users endpoint. Debouncing is
  // handled inside the picker.
  const searchUsers = useCallback(
    async (q: string): Promise<PrincipalOption[]> => {
      const url = `/api/portal/users${q ? `?q=${encodeURIComponent(q)}` : ''}`;
      const res = await fetch(url);
      if (!res.ok) return [];
      const rows: Array<{
        id: string;
        username: string;
        fullName: string;
        avatarUrl: string | null;
      }> = await res.json();
      return rows.map((u) => {
        const already = sharedUserIds.has(u.id);
        const opt: PrincipalOption = {
          id: u.id,
          title: u.fullName || u.username,
          subtitle: u.username,
          imageUrl: u.avatarUrl,
        };
        if (already) {
          opt.disabled = true;
          opt.disabledReason = 'already shared';
        }
        return opt;
      });
    },
    [sharedUserIds],
  );

  async function removeShare(share: ItemShare) {
    setError(null);
    const res = await fetch(`/api/portal/items/${itemId}/share`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        principalType: share.principalType,
        principalId: share.principalId,
      }),
    });
    if (!res.ok) {
      setError(await parseApiError(res, 'Unshare failed'));
      return;
    }
    setShares((cur) =>
      cur.filter(
        (s) =>
          !(
            s.principalType === share.principalType &&
            s.principalId === share.principalId
          ),
      ),
    );
    startTransition(() => router.refresh());
  }

  const resolvedOrgLabel =
    orgLabel === 'Your organization'
      ? t('sharing.yourOrganization')
      : orgLabel;
  const visibilityOptions: Array<{
    value: ItemAccess;
    label: string;
    desc: string;
    Icon: typeof Lock;
  }> = [
    {
      value: 'private',
      label: t('sharing.access.private'),
      desc: t('sharing.accessPrivateDesc'),
      Icon: Lock,
    },
    {
      value: 'org',
      label: resolvedOrgLabel,
      desc:
        orgLabel === 'Your organization'
          ? t('sharing.accessOrgDescDefault')
          : t('sharing.accessOrgDescNamed', { org: orgLabel }),
      Icon: Building2,
    },
    {
      value: 'public',
      label: t('sharing.access.public'),
      desc: t('sharing.accessPublicDesc'),
      Icon: Globe2,
    },
  ];
  const currentOption = visibilityOptions.find((o) => o.value === access)!;

  return (
    <div
      // data-help wires this region to the "Sharing an item" help doc
      // (#118).  Pick-a-control mode in the help drawer reads the
      // attribute and opens the matching page; the contextual help
      // button on the item detail page reads it too.
      data-help="sharing-panel"
      className="rounded-lg border border-border bg-surface-1 shadow-card"
    >
      {auditsDependencies &&
      depChainSnapshot &&
      matrixPrincipals.length > 0 ? (
        <div
          className={`flex items-center justify-between gap-3 border-b px-4 py-2.5 ${
            dependencyGapCount > 0
              ? 'border-warn/30 bg-warn/10'
              : 'border-success/30 bg-success/10'
          }`}
        >
          <div className="flex items-start gap-2 text-xs">
            <AlertTriangle
              className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                dependencyGapCount > 0 ? 'text-warn' : 'text-success'
              }`}
            />
            <div>
              <div
                className={`font-medium ${
                  dependencyGapCount > 0 ? 'text-warn' : 'text-success'
                }`}
              >
                {dependencyGapCount > 0
                  ? `${dependencyGapCount} dependency access gap${
                      dependencyGapCount === 1 ? '' : 's'
                    } across ${matrixPrincipals.length} sharee${
                      matrixPrincipals.length === 1 ? '' : 's'
                    }`
                  : 'All sharees can see every dependency'}
              </div>
              <div
                className={
                  dependencyGapCount > 0 ? 'text-warn' : 'text-success'
                }
              >
                {dependencyGapCount > 0
                  ? `Sharees missing access on a dependency item will hit a broken runtime when they open this ${subject}.`
                  : itemType === 'data_collection'
                    ? "The collection's map and basemap are visible to your sharees."
                    : 'The referenced map, basemap, layer items, and target data layers are all visible to your sharees.'}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMatrixOpen(true)}
            className={`shrink-0 rounded border px-2 py-1 text-xs font-medium ${
              dependencyGapCount > 0
                ? 'border-warn/40 bg-surface-1 text-warn hover:bg-warn/20'
                : 'border-success/40 bg-surface-1 text-success hover:bg-success/20'
            }`}
          >
            {dependencyGapCount > 0 ? 'Review and grant' : 'Open access matrix'}
          </button>
        </div>
      ) : null}
      <div className="border-b border-border p-4">
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted">
            {t('sharing.visibility')}
          </h3>
          <span className="inline-flex h-5 w-5 items-center justify-center" aria-live="polite">
            {accessSaveState === 'saving' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-muted" />
            ) : accessSaveState === 'saved' ? (
              <Check className="h-3.5 w-3.5 text-success" />
            ) : null}
          </span>
        </div>
        <div
          className="grid grid-cols-3 gap-2"
          role="radiogroup"
          aria-label={t('sharing.visibility')}
        >
          {visibilityOptions.map(({ value, label, desc, Icon }) => {
            const selected = access === value;
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => updateAccess(value)}
                disabled={pending}
                className={`flex flex-col items-start gap-1 rounded-md border p-3 text-left transition-colors disabled:opacity-50 ${
                  selected
                    ? 'border-accent bg-accent/5 ring-2 ring-accent/30'
                    : 'border-border bg-surface-1 hover:bg-surface-2'
                }`}
              >
                <div className="flex items-center gap-2">
                  <Icon
                    className={`h-4 w-4 ${selected ? 'text-accent' : 'text-muted'}`}
                  />
                  <span className="text-sm font-medium text-ink-1">{label}</span>
                </div>
                <span className="text-xs text-muted">{desc}</span>
              </button>
            );
          })}
        </div>
        {tierGaps.length > 0 ? (
          <div className="mt-3 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-ink-1">
            <strong className="font-medium">
              {access === 'public' ? 'Not open to everyone' : 'Not open to your organization'}
            </strong>
            : people who open this collection through {access === 'public' ? 'the public link' : 'your organization'} cannot read{' '}
            {tierGaps.map((n) => `"${n.title}"`).join(', ')}, so the collection will not open for them.
            {tierGaps.some((n) => n.canAdmin === false) ? (
              <span>
                {' '}
                Only the owner or an org admin can open{' '}
                {tierGaps
                  .filter((n) => n.canAdmin === false)
                  .map((n) => `"${n.title}"${n.ownerName ? ` (${n.ownerName})` : ''}`)
                  .join(', ')}
                .
              </span>
            ) : null}
            {access === 'org' && tierGaps.some((n) => n.canAdmin !== false) ? (
              <div className="mt-2">
                <button
                  type="button"
                  disabled={openingTier}
                  onClick={() => void openGapsToOrganization()}
                  className="inline-flex h-7 items-center gap-1 rounded border border-warn/40 bg-surface-1 px-2 text-xs font-medium text-warn hover:bg-warn/20 disabled:opacity-50"
                >
                  {openingTier ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                  Open these to your organization
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
        {access !== 'private' ? (
          <p className="mt-3 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-xs text-ink-1">
            <strong className="font-medium">{currentOption.label}</strong>{' '}
            {access === 'org'
              ? t('sharing.orgAlreadySeesRest')
              : t('sharing.publicMeansAnyoneRest')}
          </p>
        ) : null}
        {/* #80: tier-level geographic scope. Renders only for the
            active non-private tier so the picker stays out of sight
            when the item is private (no anonymous / org reads to
            scope). Distinct from per-share geo limits below: those
            apply to specific user / group rows, this applies to the
            access tier itself. The help-text spells out that this IS
            access control (engine clips at read time) so authors
            don't confuse it with the map-level "default view scope"
            tracked under #79. */}
        {access === 'public' || access === 'org' ? (
          <div className="mt-3 rounded-md border border-border bg-surface-1 px-3 py-3">
            <div className="flex items-center justify-between">
              <label
                htmlFor={`tier-boundary-${access}`}
                className="text-xs font-medium uppercase tracking-wide text-muted"
              >
                Geographic scope
              </label>
              <span
                className="inline-flex h-5 w-5 items-center justify-center"
                aria-live="polite"
              >
                {boundarySaveState === 'saving' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-muted" />
                ) : boundarySaveState === 'saved' ? (
                  <Check className="h-3.5 w-3.5 text-success" />
                ) : null}
              </span>
            </div>
            <select
              id={`tier-boundary-${access}`}
              value={
                access === 'public'
                  ? publicBoundaryId ?? ''
                  : orgBoundaryId ?? ''
              }
              onChange={(e) =>
                updateBoundary(access, e.target.value || null)
              }
              disabled={pending || geoBoundaryItems.length === 0}
              className="mt-2 h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-sm text-ink-1 focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <option value="">
                {geoBoundaryItems.length === 0
                  ? 'No boundary items in this org yet'
                  : 'No scope (unrestricted)'}
              </option>
              {geoBoundaryItems.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>
            <p className="mt-2 text-xs text-muted">
              When set, viewers reaching this item via{' '}
              <strong className="font-medium text-ink-1">
                {access === 'public' ? 'public access' : `${orgLabel}`}
              </strong>{' '}
              only see features inside the boundary. The clip is
              enforced at the API layer; data outside the boundary is
              not returned. Per-user / per-group shares below have
              their own geo limits which compose with this one (the
              more permissive path wins).
            </p>
          </div>
        ) : null}
      </div>

      <div className="px-4 pt-4">
        <h3 className="text-xs font-medium uppercase tracking-wide text-muted">
          Shares
        </h3>
      </div>
      {shares.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted">
          No explicit shares yet.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {shares.map((share) => {
            const groupTitle = groups.find(
              (g) => g.id === share.principalId,
            )?.title;
            return (
              <li
                key={`${share.principalType}:${share.principalId}`}
                className="flex items-center justify-between gap-3 px-4 py-3"
              >
                <div className="flex min-w-0 items-center gap-3">
                  {share.principalType === 'group' ? (
                    <UsersIcon className="h-4 w-4 shrink-0 text-muted" />
                  ) : (
                    <UserIcon className="h-4 w-4 shrink-0 text-muted" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-ink-1">
                      {share.principalType === 'group'
                        ? (groupTitle ?? share.principalId.slice(0, 8))
                        : (userNames[share.principalId] ??
                          share.principalId.slice(0, 8))}
                    </div>
                    <div className="text-xs text-muted">
                      {share.principalType}
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <select
                    value={share.permission}
                    onChange={(e) =>
                      updateSharePermission(
                        share,
                        e.target.value as SharePermission,
                      )
                    }
                    disabled={pending}
                    aria-label={t('sharing.changePermissionAria')}
                    className="h-8 rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-50"
                  >
                    <option value="view">{t('sharing.canView')}</option>
                    <option value="download">{t('sharing.canDownload')}</option>
                    {itemTypeTakesEditShare(itemType) || share.permission === 'edit' ? (
                      <option value="edit">{t('sharing.canEdit')}</option>
                    ) : null}
                    <option value="admin">{t('sharing.canAdmin')}</option>
                  </select>
                  {/* Row scope (#40). Narrows the share to features
                      the principal themselves created. Hidden for an
                      'admin' share left at "all features", where it
                      has nothing to say. The server still applies a
                      stored "only theirs" to admin shares, so in that
                      case it stays visible; otherwise raising a scoped
                      share to Admin left a restriction nobody could
                      see or change. */}
                  {share.permission !== 'admin' ||
                  (share as ItemShare & { rowScope?: 'all' | 'own' }).rowScope === 'own' ? (
                    <select
                      value={
                        (share as ItemShare & { rowScope?: 'all' | 'own' }).rowScope ?? 'all'
                      }
                      onChange={(e) =>
                        updateShareRowScope(
                          share,
                          e.target.value as 'all' | 'own',
                        )
                      }
                      disabled={pending}
                      aria-label={t('sharing.rowScopeAria')}
                      title={t('sharing.rowScopeTitle')}
                      className="h-8 rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-50"
                    >
                      <option value="all">{t('sharing.allFeatures')}</option>
                      <option value="own">{t('sharing.onlyTheirs')}</option>
                    </select>
                  ) : null}
                  <span
                    className="inline-flex h-5 w-5 items-center justify-center"
                    aria-live="polite"
                  >
                    {rowState[keyOf(share)] === 'saving' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-muted" />
                    ) : rowState[keyOf(share)] === 'saved' ? (
                      <Check className="h-3.5 w-3.5 text-success" />
                    ) : null}
                  </span>
                  <ShareExpiryPicker
                    value={
                      (share as ItemShare & { expiresAt?: string | null })
                        .expiresAt ?? null
                    }
                    onChange={(next) => void updateShareExpiry(share, next)}
                    disabled={pending}
                  />
                  <button
                    type="button"
                    onClick={() => setEditingGeoLimit(share)}
                    disabled={pending}
                    title={
                      share.geoLimit || share.geoBoundaryId
                        ? t('sharing.editGeoRestrictionTitle')
                        : t('sharing.restrictGeoTitle')
                    }
                    aria-label={t('sharing.restrictToAreaAria')}
                    className={`inline-flex h-8 w-8 items-center justify-center rounded-md disabled:opacity-50 ${
                      share.geoLimit || share.geoBoundaryId
                        ? 'bg-accent/10 text-accent hover:bg-accent/15'
                        : 'text-muted hover:bg-surface-2 hover:text-ink-1'
                    }`}
                  >
                    <MapPin className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeShare(share)}
                    disabled={pending}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-surface-2 hover:text-danger disabled:opacity-50"
                    aria-label={t('sharing.removeShareAria')}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {editingGeoLimit ? (
        <ShareGeoLimitDialog
          principalLabel={
            editingGeoLimit.principalType === 'group'
              ? (groups.find((g) => g.id === editingGeoLimit.principalId)
                  ?.title ?? editingGeoLimit.principalId.slice(0, 8))
              : (userNames[editingGeoLimit.principalId] ??
                editingGeoLimit.principalId.slice(0, 8))
          }
          initialGeoLimit={editingGeoLimit.geoLimit ?? null}
          initialGeoBoundaryId={editingGeoLimit.geoBoundaryId ?? null}
          boundaries={boundaries}
          boundariesLoaded={boundariesLoaded}
          saving={geoLimitSaving}
          onClose={() => setEditingGeoLimit(null)}
          onSave={(next) => saveGeoLimit(editingGeoLimit, next)}
        />
      ) : null}

      <div className="border-t border-border p-4">
        <div className="flex flex-wrap items-start gap-2">
          <div className="inline-flex rounded-md border border-border bg-surface-2">
            <button
              type="button"
              onClick={() => setMode('group')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-sm ${mode === 'group' ? 'bg-accent text-accent-foreground rounded-md' : 'text-muted'}`}
            >
              <UsersIcon className="h-3.5 w-3.5" />
              {t('sharing.groupTab')}
            </button>
            <button
              type="button"
              onClick={() => setMode('user')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-sm ${mode === 'user' ? 'bg-accent text-accent-foreground rounded-md' : 'text-muted'}`}
            >
              <UserIcon className="h-3.5 w-3.5" />
              {t('sharing.userTab')}
            </button>
          </div>

          {/*
            The picker submits directly on selection so there's no separate
            "Add share" button. Principals already on the item show up
            greyed-out in the list so the user knows why the row doesn't
            pop in afterwards. Permission can be adjusted before picking.
          */}
          <div className="min-w-[18rem] flex-1">
            {mode === 'group' ? (
              <PrincipalPicker
                key="group-picker"
                placeholder={t('sharing.searchGroupsPlaceholder')}
                search={searchGroups}
                onPick={(opt) =>
                  void intentShare('group', opt.id, opt.title)
                }
                emptyInitialMessage={
                  groups.length === 0
                    ? t('sharing.noGroupsYet')
                    : t('sharing.startTypingGroups')
                }
              />
            ) : (
              <PrincipalPicker
                key="user-picker"
                placeholder={t('sharing.searchPeoplePlaceholder')}
                search={searchUsers}
                onPick={(opt) =>
                  void intentShare('user', opt.id, opt.title)
                }
                emptyInitialMessage={t('sharing.startTypingPeople')}
              />
            )}
          </div>

          <select
            value={permission}
            onChange={(e) => setPermission(e.target.value as SharePermission)}
            className="h-9 rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          >
            <option value="view">{t('sharing.canView')}</option>
            {itemTypeTakesEditShare(itemType) ? (
              <option value="edit">{t('sharing.canEdit')}</option>
            ) : null}
            <option value="admin">{t('sharing.canAdmin')}</option>
          </select>
        </div>
        {itemType === 'data_collection' ? (
          <p className="mt-2 text-xs text-muted">
            {collectionNote
              ? collectionNote.what === 'none'
                ? t(collectionNote.where === 'forms' ? 'sharing.collectionNoteNoneForms' : 'sharing.collectionNoteNone')
                : t('sharing.collectionNoteSome', {
                    what: t(COLLECTION_WHAT[collectionNote.what]),
                    where: t(COLLECTION_WHERE[collectionNote.where]),
                  })
              : null}
          </p>
        ) : null}
        {error ? (
          <p className="mt-3 text-sm text-danger" role="alert">
            {error}
          </p>
        ) : null}
        {auditingPrincipal ? (
          <p className="mt-2 inline-flex items-center gap-1.5 text-xs text-muted">
            <Loader2 className="h-3 w-3 animate-spin" />
            {t('sharing.checkingDependencyAccess')}
          </p>
        ) : null}
      </div>

      {auditsDependencies && depChainSnapshot ? (
        <ItemAccessMatrix
          open={matrixOpen}
          title={
            itemType === 'data_collection'
              ? t('sharing.collectionItemAccess')
              : t('sharing.editorItemAccess')
          }
          items={depChainSnapshot.map((node) => ({
            id: node.id,
            title: node.title,
            type: node.type,
            rationale: node.rationale,
          }))}
          principals={matrixPrincipals}
          hasAccess={(itemId, p) => matrixHasAccess(itemId, p)}
          onGrantItemAccess={async (depItemId, principal) => {
            const node = depChainSnapshot.find((n) => n.id === depItemId);
            if (node?.canAdmin === false) {
              throw new Error(
                `Only the owner or an org admin can share "${node.title}". Ask ${node.ownerName ?? 'its owner'} to share it.`,
              );
            }
            await grantDependencyAccess(depItemId, principal);
          }}
          onClose={() => setMatrixOpen(false)}
          canManage
        />
      ) : null}

      <Dialog
        open={Boolean(pendingShare)}
        onOpenChange={(next) => {
          if (!next && !confirmingShare) setPendingShare(null);
        }}
      >
        <DialogContent
          size="md"
          className="flex max-h-[80vh] max-w-lg flex-col overflow-hidden p-0"
        >
          {pendingShare ? (
            <>
              <div className="flex items-start gap-3 border-b border-border px-4 py-3 pr-12">
                <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-warn/15 text-warn">
                  <AlertTriangle className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <DialogTitle className="text-sm font-semibold text-ink-0">
                    Grant access to dependencies?
                  </DialogTitle>
                  <DialogDescription className="mt-1 text-xs text-muted">
                    <span className="font-medium text-ink-1">
                      {pendingShare.principalName}
                    </span>{' '}
                    cannot see {pendingShare.missing.length} item
                    {pendingShare.missing.length === 1 ? '' : 's'} this{' '}
                    {subject} depends on. Without view access on each one,
                    the {subject} will fail to load when they open it.
                  </DialogDescription>
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                <ul className="space-y-1.5">
                  {pendingShare.missing.map((dep) => (
                    <li
                      key={dep.id}
                      className="rounded border border-warn/30 bg-warn/10 px-3 py-2"
                    >
                      <div className="text-sm font-medium text-ink-1">
                        {dep.title}
                      </div>
                      <div className="text-2xs uppercase tracking-wide text-warn">
                        {getItemTypeLabel(dep.type)}
                        {dep.rationale ? ` · ${dep.rationale}` : ''}
                      </div>
                      {dep.canAdmin === false ? (
                        <div className="mt-1 text-xs text-ink-1">
                          Only its owner or an org admin can share this. Ask{' '}
                          {dep.ownerName ?? 'its owner'} to share it.
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>

              <DialogFooter>
                <button
                  type="button"
                  disabled={confirmingShare}
                  onClick={() => setPendingShare(null)}
                  className="inline-flex h-8 items-center rounded border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                >
                  Cancel share
                </button>
                {itemType === 'data_collection' ||
                pendingShare.missing.every((n) => n.canAdmin === false) ? (
                  <button
                    type="button"
                    disabled={confirmingShare}
                    onClick={() => void shareWithoutGrants()}
                    className="inline-flex h-8 items-center rounded border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                  >
                    Share anyway
                  </button>
                ) : null}
                {pendingShare.missing.some((n) => n.canAdmin !== false) ? (
                  <button
                    type="button"
                    disabled={confirmingShare}
                    onClick={() => void confirmGrantAndShare()}
                    className="inline-flex h-8 items-center gap-1 rounded bg-warn px-3 text-xs font-medium text-white hover:bg-warn/80 disabled:opacity-50"
                  >
                    {confirmingShare ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    Share + grant view on{' '}
                    {pendingShare.missing.filter((n) => n.canAdmin !== false).length}{' '}
                    item
                    {pendingShare.missing.filter((n) => n.canAdmin !== false).length === 1 ? '' : 's'}
                  </button>
                ) : null}
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* #310 cascade prompt: when the author flips this item to
          public, offer to flip every transitively-referenced
          private/org dep to public in one click. The dialog
          self-dismisses when there are no candidates. #84: Cancel
          reverts the parent flip when the author changes their
          mind after reading the dep list. */}
      <PublicCascadeDialog
        open={cascadeOpen}
        parentId={itemId}
        parentTitle={itemTitle}
        onClose={() => {
          setCascadeOpen(false);
          router.refresh();
        }}
        onCancel={() => {
          setCascadeOpen(false);
          // Revert the parent flip back to its pre-public tier.
          // updateAccess fires the same PATCH path the original
          // flip used; revert handling is identical.
          void updateAccess(preCascadeAccess);
        }}
      />
      {/* #334 inverse cascade: when the author flips OUT of public,
          offer to revert deps that were only public because of
          this parent. */}
      <PublicCascadeRevertDialog
        open={revertOpen}
        parentId={itemId}
        parentTitle={itemTitle}
        downgradeTo={revertTarget}
        onClose={() => {
          setRevertOpen(false);
          router.refresh();
        }}
      />
    </div>
  );
}

/**
 * fetch() that resolves null instead of rejecting when the request
 * never got an answer (connection dropped, BFF restarting). The
 * optimistic sharing handlers revert on null exactly as on a failed
 * response; with a plain fetch the rejection skipped the revert and
 * left the control on a value the server never stored.
 */
async function fetchOrNull(
  input: string,
  init?: RequestInit,
): Promise<Response | null> {
  try {
    return await fetch(input, init);
  } catch {
    return null;
  }
}
