// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useFormat } from '@/lib/i18n/format';
import { useT } from '@/lib/i18n/locale-context';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Eye,
  Globe,
  Loader2,
  Shield,
  Trash2,
  Users,
  UserX,
  X,
} from 'lucide-react';
import { getItemTypeIcon, getItemTypeLabel } from '@/lib/item-type-icon';
import type { ItemType } from '@gratis-gis/shared-types';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';

/**
 * Wire shape for GET /admin/users/:id/access. Mirrors
 * UserAccessResponse on the API side -- keep these in sync; the
 * client expects the response exactly as the controller emits.
 */
export interface UserAccessBundle {
  user: {
    /** Local user.id, the join key for item_share.principal_id and
     *  group_member.user_id. Different from the Keycloak sub for
     *  seeded users -- always use this for revoke actions, not the
     *  prop userId we used to fetch the bundle. */
    id: string;
    username: string;
    fullName: string | null;
    email: string;
    orgRole: 'viewer' | 'contributor' | 'admin' | 'guest';
  };
  owned: Array<UserAccessItemRow>;
  directShared: Array<UserAccessItemRow & {
    permission: string;
    expiresAt: string | null;
  }>;
  groupShared: Array<UserAccessItemRow & {
    permission: string;
    expiresAt: string | null;
    viaGroups: Array<{ id: string; name: string }>;
  }>;
  orgAccessibleCount: number;
  publicAccessibleCount: number;
  groups: Array<{
    id: string;
    name: string;
    description: string | null;
    memberRole: string;
    memberCount: number;
  }>;
  truncated: { owned: boolean; directShared: boolean; groupShared: boolean };
  maxRows: number;
  /** True when the target user is in Keycloak but has never signed
   *  in to the portal. All lists are empty and revoke actions are
   *  inert. */
  neverSignedIn: boolean;
}

interface UserAccessItemRow {
  id: string;
  title: string;
  type: string;
  access: string;
  updatedAt: string;
}

interface Props {
  userId: string;
  username: string;
  onClose: () => void;
}

/**
 * Per-user access dialog (#89). Two tabs:
 *
 *  - Items: every item the user can see, grouped by item type for
 *    readability, with a "via" badge that explains HOW they have
 *    access. Direct shares are bulk-revocable in this tab. Items
 *    visible because of group membership are shown read-only with
 *    a "Manage in group X" button that flips to the Groups tab and
 *    pre-highlights the relevant group's row.
 *
 *  - Groups: every group the user is a member of, with a bulk
 *    "Remove from group" action. The same surface the Items tab
 *    routes to when the admin wants to revoke group-shared access.
 *
 * Open from a small "View access" button on the /admin/users row.
 * Refetches the bundle each time it opens; mutations refetch in
 * place so the counts stay in sync as the admin works.
 */
export function UserAccessDialog({ userId, username, onClose }: Props) {
  const t = useT();
  const [tab, setTab] = useState<'items' | 'groups'>('items');
  const [bundle, setBundle] = useState<UserAccessBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);

  // Selection state -- two independent sets so checkboxes in the
  // Items tab don't collide with checkboxes in the Groups tab.
  const [selectedShares, setSelectedShares] = useState<Set<string>>(new Set());
  const [selectedGroups, setSelectedGroups] = useState<Set<string>>(new Set());

  // When the Items tab routes to "Manage in group X", remember
  // the group id so we can highlight + scroll to it.
  const [highlightGroupId, setHighlightGroupId] = useState<string | null>(null);

  // Hide owned items by default. Admin can't revoke ownership from
  // this dialog (use the reassign flow instead), so the rows are
  // pure noise for the routine "review and revoke shares" workflow.
  // Flip on for the troubleshooting case ("why can't user X see Y?")
  // when seeing every accessible item is what the admin wants.
  const [showOwned, setShowOwned] = useState(false);

  // The mount effect passes an abort signal so closing the dialog
  // (or reopening it for a different user) cancels the in-flight
  // bundle fetch instead of letting the stale response land on the
  // wrong user's dialog. Post-mutation refreshes omit the signal.
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const r = await fetch(
          `/api/portal/admin/users/${userId}/access`,
          signal ? { signal } : {},
        );
        if (!r.ok) {
          throw new Error(`HTTP ${r.status}`);
        }
        const body = (await r.json()) as UserAccessBundle;
        if (signal?.aborted) return;
        setBundle(body);
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return;
        setError((e as Error).message ?? t('adminUsers.access.errLoad'));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [userId, t],
  );

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  // Esc closes; matches the rest of the dialog set.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  function flashMessage(msg: string) {
    setFlash(msg);
    setTimeout(() => setFlash((curr) => (curr === msg ? null : curr)), 3500);
  }

  /**
   * Run one request per id (four at a time) and report which failed.
   * The first failure used to stop the whole batch with the earlier
   * removals done but still listed and ticked, so pressing the button
   * again failed on the first row, which was already gone.
   */
  async function collectFailures(
    ids: string[],
    fn: (id: string) => Promise<void>,
  ): Promise<{ ids: string[]; message: string }> {
    const failedIds: string[] = [];
    let message = '';
    await runBatched(ids, 4, async (id) => {
      try {
        await fn(id);
      } catch (e) {
        failedIds.push(id);
        if (!message) message = e instanceof Error ? e.message : String(e);
      }
    });
    return { ids: failedIds, message };
  }

  async function bulkRevokeShares() {
    if (!bundle || selectedShares.size === 0) return;
    setBusy(true);
    setError(null);
    const ids = Array.from(selectedShares);
    // ItemShare.principalId references the LOCAL user.id, not the
    // Keycloak sub. The bundle's user.id has been resolved via
    // username to the canonical local id, so use that here.
    const localUserId = bundle.user.id;
    try {
      // One DELETE per share. The /items/:id/share endpoint takes
      // the principal in the body, so we call it once per item.
      // Concurrency capped at 4 so the API isn't hammered when the
      // admin ticks 50 rows.
      const failed = await collectFailures(ids, async (itemId) => {
        const r = await fetch(`/api/portal/items/${itemId}/share`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            principalType: 'user',
            principalId: localUserId,
          }),
        });
        if (!r.ok) {
          throw new Error(
            t('adminUsers.access.errItemHttp', {
              id: itemId.slice(0, 8),
              status: String(r.status),
            }),
          );
        }
      });
      if (failed.ids.length > 0) {
        // Keep only the rows that failed ticked and reload, so a retry
        // does not trip over shares that were already removed.
        setSelectedShares(new Set(failed.ids));
        await reload();
        throw new Error(failed.message);
      }
      flashMessage(
        t('adminUsers.access.toastRevokedShares', {
          count: ids.length,
          username,
        }),
      );
      setSelectedShares(new Set());
      await reload();
    } catch (e) {
      setError((e as Error).message ?? t('adminUsers.access.errRevokeShares'));
    } finally {
      setBusy(false);
    }
  }

  async function bulkRemoveFromGroups() {
    if (!bundle || selectedGroups.size === 0) return;
    setBusy(true);
    setError(null);
    const ids = Array.from(selectedGroups);
    // GroupMember.userId references the LOCAL user.id; same caveat
    // as bulkRevokeShares above.
    const localUserId = bundle.user.id;
    try {
      const failed = await collectFailures(ids, async (groupId) => {
        const r = await fetch(
          `/api/portal/groups/${groupId}/members/${localUserId}`,
          { method: 'DELETE' },
        );
        if (!r.ok) {
          throw new Error(
            t('adminUsers.access.errGroupHttp', {
              id: groupId.slice(0, 8),
              status: String(r.status),
            }),
          );
        }
      });
      if (failed.ids.length > 0) {
        setSelectedGroups(new Set(failed.ids));
        await reload();
        throw new Error(failed.message);
      }
      flashMessage(
        t('adminUsers.access.toastRemovedFromGroups', {
          count: ids.length,
          username,
        }),
      );
      setSelectedGroups(new Set());
      await reload();
    } catch (e) {
      setError(
        (e as Error).message ?? t('adminUsers.access.errRemoveFromGroups'),
      );
    } finally {
      setBusy(false);
    }
  }

  function jumpToGroup(groupId: string) {
    setHighlightGroupId(groupId);
    setTab('groups');
    // Scroll the highlighted row into view after the tab swap renders.
    setTimeout(() => {
      const el = document.getElementById(`uad-group-${groupId}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 50);
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent
        size="lg"
        className="flex h-[80vh] !max-w-3xl flex-col overflow-hidden p-0"
      >
        {/* Header */}
        <div className="border-b border-border px-4 py-3 pr-12">
          <div className="flex items-center gap-2">
            <Eye className="h-4 w-4 text-accent" />
            <DialogTitle className="text-sm font-semibold text-ink-0">
              {t('adminUsers.access.title', { username })}
            </DialogTitle>
          </div>
          <DialogDescription className="mt-0.5 text-xs">
            {t('adminUsers.access.description')}
          </DialogDescription>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1 border-b border-border px-3 pt-2">
          <TabButton
            active={tab === 'items'}
            onClick={() => setTab('items')}
            label={
              bundle
                ? t('adminUsers.access.tabItemsCount', {
                    count:
                      (showOwned ? bundle.owned.length : 0) +
                      bundle.directShared.length +
                      bundle.groupShared.length,
                  })
                : t('adminUsers.access.tabItems')
            }
          />
          <TabButton
            active={tab === 'groups'}
            onClick={() => setTab('groups')}
            label={
              bundle
                ? t('adminUsers.access.tabGroupsCount', {
                    count: bundle.groups.length,
                  })
                : t('adminUsers.access.tabGroups')
            }
          />
        </div>

        {/* Bulk action bar */}
        {tab === 'items' && selectedShares.size > 0 ? (
          <BulkBar
            label={t('adminUsers.access.bulkSharesSelected', {
              count: selectedShares.size,
            })}
            actionLabel={t('adminUsers.access.bulkRevokeShare')}
            clearLabel={t('adminUsers.access.clear')}
            tone="danger"
            busy={busy}
            onAction={bulkRevokeShares}
            onClear={() => setSelectedShares(new Set())}
          />
        ) : null}
        {tab === 'groups' && selectedGroups.size > 0 ? (
          <BulkBar
            label={t('adminUsers.access.bulkMembershipsSelected', {
              count: selectedGroups.size,
            })}
            actionLabel={t('adminUsers.access.bulkRemoveFromGroup', {
              username,
            })}
            clearLabel={t('adminUsers.access.clear')}
            tone="warn"
            busy={busy}
            onAction={bulkRemoveFromGroups}
            onClear={() => setSelectedGroups(new Set())}
          />
        ) : null}

        {flash ? (
          <div className="mx-3 mt-2 inline-flex items-center gap-1 rounded-md border border-success/40 bg-success/10 px-2 py-1 text-2xs text-success">
            <CheckCircle2 className="h-3.5 w-3.5" />
            {flash}
          </div>
        ) : null}
        {error ? (
          <div className="mx-3 mt-2 inline-flex items-start gap-1 rounded-md border border-danger/30 bg-danger/5 px-2 py-1 text-2xs text-danger">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        ) : null}

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          {loading ? (
            <div className="flex h-full items-center justify-center text-muted">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : !bundle ? (
            <p className="text-sm text-muted">{t('adminUsers.access.noData')}</p>
          ) : bundle.neverSignedIn ? (
            <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-3 text-sm text-warn">
              {t('adminUsers.access.neverSignedIn')}
            </p>
          ) : tab === 'items' ? (
            <ItemsTab
              bundle={bundle}
              showOwned={showOwned}
              onToggleShowOwned={() => setShowOwned((v) => !v)}
              selected={selectedShares}
              onToggleShare={(id) =>
                setSelectedShares((s) => {
                  const next = new Set(s);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                })
              }
              onJumpToGroup={jumpToGroup}
            />
          ) : (
            <GroupsTab
              bundle={bundle}
              highlightId={highlightGroupId}
              selected={selectedGroups}
              onToggleGroup={(id) =>
                setSelectedGroups((s) => {
                  const next = new Set(s);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                })
              }
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------
// Tab content
// ---------------------------------------------------------------

function ItemsTab({
  bundle,
  showOwned,
  onToggleShowOwned,
  selected,
  onToggleShare,
  onJumpToGroup,
}: {
  bundle: UserAccessBundle;
  showOwned: boolean;
  onToggleShowOwned: () => void;
  selected: Set<string>;
  onToggleShare: (itemId: string) => void;
  onJumpToGroup: (groupId: string) => void;
}) {
  const t = useT();
  const fmt = useFormat();
  // Group all "items" rows by their item type for readability.
  // Each row carries a `via` discriminator that drives both the
  // badge color and which row actions are available.
  type Row =
    | (UserAccessItemRow & { via: 'owns' })
    | (UserAccessItemRow & {
        via: 'share';
        permission: string;
        expiresAt: string | null;
      })
    | (UserAccessItemRow & {
        via: 'group';
        permission: string;
        expiresAt: string | null;
        viaGroups: Array<{ id: string; name: string }>;
      });
  // Owned rows are hidden by default since the admin can't revoke
  // ownership from this dialog (use the reassign flow). Toggle-on
  // is for the troubleshooting case where the admin wants to see
  // every accessible item in one list.
  const rows: Row[] = [
    ...(showOwned
      ? bundle.owned.map((i) => ({ ...i, via: 'owns' as const }))
      : []),
    ...bundle.directShared.map((s) => ({ ...s, via: 'share' as const })),
    ...bundle.groupShared.map((g) => ({ ...g, via: 'group' as const })),
  ];

  const byType = new Map<string, Row[]>();
  for (const r of rows) {
    const list = byType.get(r.type) ?? [];
    list.push(r);
    byType.set(r.type, list);
  }
  const types = Array.from(byType.keys()).sort();

  return (
    <div className="space-y-3">
      {/* Filter strip: owned-items toggle + org/public summary. Owned
          items are hidden by default since the admin can't revoke
          ownership from this dialog (use the reassign flow). The
          count next to the checkbox tells the admin how many extra
          rows would appear when toggled on. */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-2xs text-muted">
        <label className="inline-flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={showOwned}
            onChange={onToggleShowOwned}
            className="h-3.5 w-3.5 cursor-pointer"
          />
          <span>
            {t('adminUsers.access.showOwned', {
              count: fmt.number(bundle.owned.length),
            })}
          </span>
        </label>
        {bundle.orgAccessibleCount + bundle.publicAccessibleCount > 0 ? (
          <span>
            <Globe className="mr-1 inline h-3 w-3" />
            {t('adminUsers.access.orgPublicSummary', {
              orgCount: fmt.number(bundle.orgAccessibleCount),
              publicCount: fmt.number(bundle.publicAccessibleCount),
            })}
          </span>
        ) : null}
      </div>

      {rows.length === 0 ? (
        <p className="rounded-md border border-border bg-surface-1 px-3 py-6 text-center text-sm text-muted">
          {t('adminUsers.access.itemsEmpty')}
        </p>
      ) : (
        types.map((type) => {
          const list = byType.get(type) ?? [];
          const Icon = getItemTypeIcon(type as ItemType);
          const label = getItemTypeLabel(type as ItemType);
          return (
            <section
              key={type}
              className="overflow-hidden rounded-md border border-border"
            >
              <header className="flex items-center gap-2 border-b border-border bg-surface-2 px-3 py-1.5 text-2xs font-medium uppercase tracking-wide text-muted">
                <Icon className="h-3.5 w-3.5" />
                {label}
                <span className="ml-1 text-muted/60">({list.length})</span>
              </header>
              <ul className="divide-y divide-border">
                {list.map((row) => (
                  <li
                    key={`${row.via}:${row.id}`}
                    className="flex items-center gap-2 px-3 py-2 text-sm"
                  >
                    {row.via === 'share' ? (
                      <input
                        type="checkbox"
                        checked={selected.has(row.id)}
                        onChange={() => onToggleShare(row.id)}
                        aria-label={t('adminUsers.access.selectShareAria', {
                          title: row.title,
                        })}
                        className="h-3.5 w-3.5 cursor-pointer"
                      />
                    ) : (
                      <span className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <Link
                      href={`/items/${row.id}`}
                      className="flex-1 truncate text-ink-0 hover:text-accent"
                      title={row.title}
                    >
                      {row.title}
                    </Link>
                    <ViaBadge
                      {...(row.via === 'owns'
                        ? { via: 'owns' as const }
                        : row.via === 'share'
                          ? {
                              via: 'share' as const,
                              permission: row.permission,
                              expiresAt: row.expiresAt,
                            }
                          : {
                              via: 'group' as const,
                              permission: row.permission,
                              expiresAt: row.expiresAt,
                              viaGroups: row.viaGroups,
                            })}
                    />
                    {row.via === 'group' ? (
                      <button
                        type="button"
                        onClick={() => onJumpToGroup(row.viaGroups[0]!.id)}
                        className="rounded border border-border bg-surface-1 px-2 py-0.5 text-2xs hover:bg-surface-2"
                        title={t('adminUsers.access.manageInGroupTitle', {
                          name: row.viaGroups[0]!.name,
                        })}
                      >
                        {t('adminUsers.access.manageInGroup')}
                      </button>
                    ) : null}
                    <Link
                      href={`/items/${row.id}`}
                      className="inline-flex items-center text-2xs text-accent hover:underline"
                      title={t('adminUsers.access.openItem')}
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          );
        })
      )}

      {/* Truncation note: when any list capped out, surface it so
          the admin doesn't think they've seen the whole picture. */}
      {bundle.truncated.owned ||
      bundle.truncated.directShared ||
      bundle.truncated.groupShared ? (
        <p className="text-2xs text-muted">
          {t('adminUsers.access.truncationNote', { maxRows: bundle.maxRows })}
        </p>
      ) : null}
    </div>
  );
}

function GroupsTab({
  bundle,
  highlightId,
  selected,
  onToggleGroup,
}: {
  bundle: UserAccessBundle;
  highlightId: string | null;
  selected: Set<string>;
  onToggleGroup: (groupId: string) => void;
}) {
  const t = useT();
  if (bundle.groups.length === 0) {
    return (
      <p className="rounded-md border border-border bg-surface-1 px-3 py-6 text-center text-sm text-muted">
        {t('adminUsers.access.groupsEmpty')}
      </p>
    );
  }
  return (
    <ul className="space-y-1">
      {bundle.groups.map((g) => {
        const isHighlight = highlightId === g.id;
        return (
          <li
            key={g.id}
            id={`uad-group-${g.id}`}
            className={`flex items-center gap-2 rounded-md border px-3 py-2 text-sm ${
              isHighlight
                ? 'border-accent bg-accent/5 ring-2 ring-accent/30'
                : 'border-border bg-surface-1'
            }`}
          >
            <input
              type="checkbox"
              checked={selected.has(g.id)}
              onChange={() => onToggleGroup(g.id)}
              aria-label={t('adminUsers.access.selectGroupAria', {
                name: g.name,
              })}
              className="h-3.5 w-3.5 cursor-pointer"
            />
            <Users className="h-4 w-4 text-muted" />
            <div className="flex flex-1 flex-col truncate">
              <span className="truncate text-ink-0">{g.name}</span>
              {g.description ? (
                <span className="truncate text-2xs text-muted">
                  {g.description}
                </span>
              ) : null}
            </div>
            <span className="rounded bg-surface-2 px-1.5 py-0.5 text-2xs font-medium text-muted">
              {g.memberRole === 'owner' ? (
                <Shield className="mr-1 inline h-3 w-3" />
              ) : null}
              {g.memberRole}
            </span>
            <span className="text-2xs text-muted">
              {t('adminUsers.access.memberCount', { count: g.memberCount })}
            </span>
            <Link
              href={`/groups/${g.id}`}
              className="inline-flex items-center text-2xs text-accent hover:underline"
              title={t('adminUsers.access.openGroup')}
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

type ViaBadgeProps =
  | { via: 'owns' }
  | { via: 'share'; permission: string; expiresAt: string | null }
  | {
      via: 'group';
      permission: string;
      expiresAt: string | null;
      viaGroups: Array<{ id: string; name: string }>;
    };

function ViaBadge(props: ViaBadgeProps) {
  const t = useT();
  const fmt = useFormat();
  if (props.via === 'owns') {
    return (
      <span className="rounded bg-surface-2 px-1.5 py-0.5 text-2xs font-medium text-muted">
        {t('adminUsers.access.viaOwner')}
      </span>
    );
  }
  if (props.via === 'share') {
    const expiresAt = props.expiresAt;
    const expired =
      expiresAt !== null && Date.parse(expiresAt) <= Date.now();
    const label = expiresAt
      ? expired
        ? t('adminUsers.access.viaDirectExpired', {
            permission: props.permission,
          })
        : t('adminUsers.access.viaDirectTimed', {
            permission: props.permission,
          })
      : t('adminUsers.access.viaDirect', { permission: props.permission });
    return (
      <span
        className={
          expired
            ? 'rounded bg-danger/10 px-1.5 py-0.5 text-2xs font-medium text-danger'
            : 'rounded bg-success/10 px-1.5 py-0.5 text-2xs font-medium text-success'
        }
        {...(expiresAt
          ? {
              title: expired
                ? t('adminUsers.access.expiredTitle', {
                    date: fmt.dateTime(expiresAt),
                  })
                : t('adminUsers.access.expiresTitle', {
                    date: fmt.dateTime(expiresAt),
                  }),
            }
          : {})}
      >
        {label}
      </span>
    );
  }
  // via === 'group'
  const groupNames = props.viaGroups.map((g) => g.name).join(', ');
  const viaLabel =
    props.viaGroups.length > 1
      ? t('adminUsers.access.viaGroupMany', { count: props.viaGroups.length })
      : t('adminUsers.access.viaGroupOne', { name: groupNames });
  return (
    <span
      className="rounded bg-warn/15 px-1.5 py-0.5 text-2xs font-medium text-warn"
      title={t('adminUsers.access.viaGroupTitle', { names: groupNames })}
    >
      {viaLabel}
      {props.permission
        ? t('adminUsers.access.viaGroupPermissionSuffix', {
            permission: props.permission,
          })
        : ''}
    </span>
  );
}

function TabButton({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-t border border-b-0 px-3 py-1 text-xs font-medium ${
        active
          ? 'border-border bg-surface-1 text-ink-0'
          : 'border-transparent text-muted hover:bg-surface-2 hover:text-ink-1'
      }`}
    >
      {label}
    </button>
  );
}

function BulkBar({
  label,
  actionLabel,
  clearLabel,
  tone,
  busy,
  onAction,
  onClear,
}: {
  label: string;
  actionLabel: string;
  clearLabel: string;
  tone: 'danger' | 'warn';
  busy: boolean;
  onAction: () => void;
  onClear: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-accent/20 bg-accent/5 px-4 py-2">
      <div className="flex items-center gap-2 text-xs">
        <span className="font-medium text-accent">{label}</span>
        <button
          type="button"
          onClick={onClear}
          disabled={busy}
          className="inline-flex items-center gap-1 text-muted hover:text-ink-1 disabled:opacity-50"
        >
          <X className="h-3 w-3" />
          {clearLabel}
        </button>
      </div>
      <button
        type="button"
        onClick={onAction}
        disabled={busy}
        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium disabled:opacity-50 ${
          tone === 'danger'
            ? 'border-danger bg-danger/10 text-danger hover:bg-danger/20'
            : 'border-warn/50 bg-warn/10 text-warn hover:bg-warn/20'
        }`}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : tone === 'danger' ? (
          <Trash2 className="h-3.5 w-3.5" />
        ) : (
          <UserX className="h-3.5 w-3.5" />
        )}
        {actionLabel}
      </button>
    </div>
  );
}

/**
 * Bounded-concurrency runner. Mirrors the helper on the
 * housekeeping view; pulled local to avoid a cross-import for a
 * 6-line helper.
 */
async function runBatched<T>(
  ids: T[],
  concurrency: number,
  fn: (id: T) => Promise<unknown>,
): Promise<void> {
  for (let i = 0; i < ids.length; i += concurrency) {
    const batch = ids.slice(i, i + concurrency);
    await Promise.all(batch.map((id) => fn(id)));
  }
}
