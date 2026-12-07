// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Eye,
  KeyRound,
  Loader2,
  Lock,
  MailPlus,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
} from 'lucide-react';
import type { AdminUserRow } from './page';
import { ReassignOwnerDialog } from '@/components/reassign-owner-dialog';
import { ShareExpiryPicker } from '@/components/share-expiry-picker';
import { UserAccessDialog } from './user-access-dialog';
import { ImportedPeoplePanel } from './imported-people-panel';
import { OrgInvitesPanel } from './org-invites-panel';
import { useAlert, useConfirm } from '@/components/dialog-provider';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog';
import { useFormat } from '@/lib/i18n/format';
import { useT } from '@/lib/i18n/locale-context';
import { adminUsersPageQuery, fetchAllAdminUsers } from '@/lib/admin-users-paging';
import { inviteConflictKey } from '@/lib/invite-conflict';

/**
 * Admin-side users table.
 *
 * All mutations go through the portal-api's /api/admin/users/*
 * endpoints, which proxy to Keycloak's Admin REST API after
 * AdminGuard confirms the caller's orgRole === 'admin'.
 *
 * Invite flow: POST to /api/admin/users with sendSetupEmail:true.
 * Keycloak sends the UPDATE_PASSWORD + VERIFY_EMAIL email. The
 * invitee establishes their password via that link: we never
 * handle raw passwords.
 */
type OrgRole = 'viewer' | 'contributor' | 'admin' | 'guest';

interface Props {
  initialUsers: AdminUserRow[];
  /**
   * Caller's local user id (from /users/me). Used by the row
   * renderer to disable mutation controls on the caller's own row
   * so the server-side self-mutation refusal (#133) doesn't
   * surprise them with a 400. Server still gates regardless; this
   * is purely a "no broken affordances" UX layer.
   */
  currentUserId: string;
}

export function AdminUsersView({ initialUsers, currentUserId }: Props) {
  const t = useT();
  const fmt = useFormat();
  const confirm = useConfirm();
  const [users, setUsers] = useState<AdminUserRow[]>(initialUsers);
  const [query, setQuery] = useState('');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [editing, setEditing] = useState<AdminUserRow | null>(null);
  // "View access" dialog target (#89). Separate from `editing` so
  // an admin can have one of each open without contention.
  const [viewingAccess, setViewingAccess] = useState<AdminUserRow | null>(null);
  const [working, setWorking] = useState<string | null>(null); // keyed by user id
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // When a delete is blocked by owned items, stash the target + item
  // count here so the reassign dialog can render above the table.
  const [deleteWithItems, setDeleteWithItems] = useState<{
    user: AdminUserRow;
    items: Array<{ id: string; title: string; type: string }>;
  } | null>(null);

  /**
   * Live count of active admins in the org. "Active" mirrors the
   * server-side definition in admin-users.controller.ts: orgRole
   * === 'admin' AND enabled AND no past-due auto-disable. When
   * this is 1 we disable role-change / disable / delete on the
   * remaining admin so the UI doesn't offer an action the server
   * would 400. Recomputes on every users-state change so a
   * just-promoted user lifts the floor immediately.
   */
  const activeAdminCount = useMemo(() => {
    const now = Date.now();
    return users.reduce((n, u) => {
      const role = (u.attributes?.org_role?.[0] ?? 'viewer') as OrgRole;
      if (role !== 'admin') return n;
      if (!u.enabled) return n;
      if (u.autoDisableAt && new Date(u.autoDisableAt).getTime() <= now) return n;
      return n + 1;
    }, 0);
  }, [users]);

  /**
   * Per-row guard. Returns a non-null string explaining why this
   * action is disabled, or null when it's allowed. Mirrors the four
   * server-side invariants so the message matches the (would-be)
   * 400/403 the API would throw.
   *
   * `action` distinguishes between losing-an-admin actions (which
   * trip the sole-admin floor) and non-losing actions (rename).
   */
  /** `currentUserId` is the local id from /users/me; rows carry the
   *  Keycloak id, which differs for seeded accounts. */
  function isCurrentUser(u: AdminUserRow): boolean {
    return u.id === currentUserId || u.localId === currentUserId;
  }

  function guardReason(
    u: AdminUserRow,
    action: 'role' | 'disable' | 'delete' | 'reset' | 'edit',
  ): string | null {
    if (u.isProtected) {
      return t('adminUsers.guardProtected');
    }
    const isSelf = isCurrentUser(u);
    if (isSelf && (action === 'role' || action === 'disable' || action === 'delete')) {
      return t('adminUsers.guardSelf');
    }
    const role = (u.attributes?.org_role?.[0] ?? 'viewer') as OrgRole;
    const wouldLoseAdmin =
      role === 'admin' &&
      u.enabled &&
      (action === 'role' || action === 'disable' || action === 'delete');
    if (wouldLoseAdmin && activeAdminCount <= 1) {
      return t('adminUsers.guardLastAdmin');
    }
    return null;
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return users;
    return users.filter((u) => {
      const hay = [
        u.username,
        u.email,
        u.firstName,
        u.lastName,
        u.fullName,
      ]
        .filter((s): s is string => typeof s === 'string')
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [query, users]);

  const flash = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 2500);
  }, []);

  async function refresh() {
    try {
      const rows = await fetchAllAdminUsers(async (first, max) => {
        const res = await fetch(
          `/api/portal/admin/users?${adminUsersPageQuery(first, max)}`,
        );
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as AdminUserRow[];
      });
      setUsers(rows);
    } catch {
      /* non-fatal: the list stays as-is */
    }
  }

  /** fetch for the row actions. A rejected fetch (connection
   *  dropped) used to skip the line that clears `working`, which left
   *  the row's controls disabled with no message until a reload. */
  async function fetchOrReport(url: string, init?: RequestInit): Promise<Response | null> {
    try {
      return await fetch(url, init);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  async function setEnabled(user: AdminUserRow, enabled: boolean) {
    setWorking(user.id);
    setError(null);
    const res = await fetchOrReport(`/api/portal/admin/users/${user.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    setWorking(null);
    if (!res) return;
    if (!res.ok) {
      setError(
        enabled
          ? t('adminUsers.errCouldNotEnable', {
              username: user.username,
              status: String(res.status),
            })
          : t('adminUsers.errCouldNotDisable', {
              username: user.username,
              status: String(res.status),
            }),
      );
      return;
    }
    setUsers((prev) =>
      prev.map((u) => (u.id === user.id ? { ...u, enabled } : u)),
    );
    flash(
      enabled
        ? t('adminUsers.toastEnabled', { username: user.username })
        : t('adminUsers.toastDisabled', { username: user.username }),
    );
  }

  async function setRole(user: AdminUserRow, orgRole: OrgRole) {
    setWorking(user.id);
    setError(null);
    const res = await fetchOrReport(`/api/portal/admin/users/${user.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgRole }),
    });
    setWorking(null);
    if (!res) return;
    if (!res.ok) {
      setError(
        t('adminUsers.errChangeRole', {
          username: user.username,
          status: String(res.status),
        }),
      );
      return;
    }
    setUsers((prev) =>
      prev.map((u) =>
        u.id === user.id
          ? {
              ...u,
              attributes: { ...(u.attributes ?? {}), org_role: [orgRole] },
            }
          : u,
      ),
    );
    flash(
      t('adminUsers.toastRoleSet', { username: user.username, role: orgRole }),
    );
  }

  /**
   * Actual delete call: assumes the caller has already verified the
   * user has no owned items (or has reassigned them). Called either
   * directly (clean path) or from the reassign-and-delete flow below.
   *
   * Idempotency: a 404 from upstream means the user is already gone
   * from Keycloak (dev-realm reset, prior partial delete, etc.). We
   * still drop the row from the local table state and surface the
   * deletion as successful since "user is gone" is the desired
   * end state -- the server-side handler does the local-DB cleanup
   * by username.
   */
  async function performDelete(user: AdminUserRow) {
    setWorking(user.id);
    setError(null);
    const res = await fetchOrReport(`/api/portal/admin/users/${user.id}`, {
      method: 'DELETE',
    });
    setWorking(null);
    if (!res) return;
    if (res.status === 409) {
      // The server refuses while the user still owns something the
      // preflight cannot see (items in the trash, groups) and says
      // what, so show its words.
      const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
      setError(
        typeof body?.message === 'string'
          ? body.message
          : t('adminUsers.errDelete', { status: '409' }),
      );
      return;
    }
    if (!res.ok && res.status !== 404) {
      setError(t('adminUsers.errDelete', { status: String(res.status) }));
      return;
    }
    setUsers((prev) => prev.filter((u) => u.id !== user.id));
    flash(t('adminUsers.toastDeleted', { username: user.username }));
  }

  async function removeUser(user: AdminUserRow) {
    setError(null);
    // Preflight: does this user own anything? If so, offer to
    // reassign first. The server refuses the delete (409) while the
    // user owns any item or group, including items in the trash,
    // which this list does not show.
    setWorking(user.id);
    try {
      // Paged walk, not a single fetch: the list endpoint caps each
      // response now, and this preflight must see EVERY owned item;
      // missing rows past the cap would let a delete orphan them.
      const owned: Array<{ id: string; title: string; type: string }> = [];
      const PAGE = 1000;
      for (let page = 0; page < 50; page += 1) {
        // Items carry the portal's own user id as owner, which is not
        // the Keycloak id for seeded accounts.
        const ownerId = user.localId ?? user.id;
        const res = await fetchOrReport(
          `/api/portal/items?ownerId=${encodeURIComponent(ownerId)}` +
            `&limit=${PAGE}&offset=${page * PAGE}`,
        );
        if (!res) return;
        if (!res.ok) {
          setError(
            t('adminUsers.errCheckOwned', { status: String(res.status) }),
          );
          return;
        }
        const rows = (await res.json()) as Array<{
          id: string;
          title: string;
          type: string;
        }>;
        owned.push(...rows);
        if (rows.length < PAGE) break;
      }
      if (owned.length > 0) {
        // Stash and let the dialog drive reassign-then-delete.
        setDeleteWithItems({ user, items: owned });
        return;
      }
    } finally {
      setWorking(null);
    }
    const ok = await confirm({
      title: t('adminUsers.confirmDeleteTitle'),
      message: t('adminUsers.confirmDeleteMessage', { username: user.username }),
      confirmLabel: t('common.delete'),
      variant: 'danger',
    });
    if (!ok) return;
    await performDelete(user);
  }

  /**
   * Handler for the reassign-then-delete dialog. Does the bulk
   * reassign in one call, then the delete.
   */
  async function reassignAndDelete(
    newOwnerId: string,
    keepPreviousOwnerAccess: 'view' | 'download' | 'edit' | 'admin' | null,
  ) {
    if (!deleteWithItems) return;
    setError(null);
    const res = await fetchOrReport('/api/portal/items/bulk/reassign-owner', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        itemIds: deleteWithItems.items.map((i) => i.id),
        newOwnerId,
        keepPreviousOwnerAccess,
      }),
    });
    if (!res) return;
    if (!res.ok) {
      setError(
        t('adminUsers.errReassign', {
          status: String(res.status),
          detail: await res.text().catch(() => ''),
        }),
      );
      return;
    }
    const userToDelete = deleteWithItems.user;
    const itemCount = deleteWithItems.items.length;
    setDeleteWithItems(null);
    flash(
      t('adminUsers.toastReassignDeleting', {
        username: userToDelete.username,
        count: itemCount,
      }),
    );
    await performDelete(userToDelete);
  }

  async function sendReset(user: AdminUserRow) {
    if (!user.email) {
      setError(t('adminUsers.errNoEmail', { username: user.username }));
      return;
    }
    setWorking(user.id);
    setError(null);
    const res = await fetchOrReport(
      `/api/portal/admin/users/${user.id}/reset-password`,
      { method: 'POST' },
    );
    setWorking(null);
    if (!res) return;
    if (!res.ok) {
      setError(
        t('adminUsers.errResetEmail', { status: String(res.status) }),
      );
      return;
    }
    flash(t('adminUsers.toastResetSent', { email: user.email }));
  }

  function onInvited(created: AdminUserRow) {
    setUsers((prev) => [created, ...prev]);
    setInviteOpen(false);
    flash(t('adminUsers.toastInvited', { username: created.username }));
    // Pull fresh data so any extra fields Keycloak sets on create
    // (emailVerified flag, etc.) are reflected.
    void refresh();
  }

  function onEdited(updated: AdminUserRow) {
    setUsers((prev) =>
      prev.map((u) => (u.id === updated.id ? { ...u, ...updated } : u)),
    );
    setEditing(null);
    flash(t('adminUsers.toastUpdated', { username: updated.username }));
  }

  return (
    <div>
      {/* Toolbar */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('adminUsers.searchPlaceholder')}
            className="h-9 w-full rounded-md border border-border bg-surface-1 pl-8 pr-3 text-sm text-ink-1 focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
        </label>
        <button
          type="button"
          onClick={() => setInviteOpen(true)}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90"
        >
          <Plus className="h-4 w-4" />
          {t('adminUsers.inviteUser')}
        </button>
      </div>

      <OrgInvitesPanel />
      <ImportedPeoplePanel onInvited={() => void refresh()} />

      {error ? (
        <div
          role="alert"
          className="mb-3 flex items-start gap-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      ) : null}
      {toast ? (
        <div className="mb-3 inline-flex items-center gap-1 rounded-md border border-success/30 bg-success/10 px-2 py-1 text-xs text-success">
          <Check className="h-3.5 w-3.5" />
          {toast}
        </div>
      ) : null}

      {/* Table. `overflow-x-auto` so the row's per-user action
          buttons (Access, Edit, Reset, Disable, Delete) stay
          reachable on narrow viewports. Previously the wrapper
          had `overflow-hidden`, which cleanly clipped the actions
          column off-screen with no scroll affordance. The table's
          `min-w-[900px]` prevents column squish that would crush
          the action buttons together; below that width the user
          gets horizontal scroll instead. A proper responsive
          card-on-narrow layout is queued separately. */}
      <div className="overflow-x-auto rounded-lg border border-border bg-surface-1">
        <table className="w-full min-w-[900px] text-sm">
          <thead className="bg-surface-2 text-xs text-muted">
            <tr>
              <th className="px-3 py-2 text-left font-medium">
                {t('adminUsers.colName')}
              </th>
              <th className="px-3 py-2 text-left font-medium">
                {t('adminUsers.colUsername')}
              </th>
              <th className="px-3 py-2 text-left font-medium">
                {t('adminUsers.colEmail')}
              </th>
              <th className="px-3 py-2 text-left font-medium">
                {t('adminUsers.colRole')}
              </th>
              <th className="px-3 py-2 text-left font-medium">
                {t('adminUsers.colLastLogin')}
              </th>
              <th className="px-3 py-2 text-left font-medium">
                {t('adminUsers.colStatus')}
              </th>
              <th className="px-3 py-2 text-right font-medium">
                {t('adminUsers.colActions')}
              </th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  className="px-3 py-8 text-center text-sm text-muted"
                >
                  {users.length === 0
                    ? t('adminUsers.emptyNoUsers')
                    : t('adminUsers.emptyNoMatch')}
                </td>
              </tr>
            ) : (
              filtered.map((u) => {
                const role = (u.attributes?.org_role?.[0] ?? 'viewer') as OrgRole;
                const busy = working === u.id;
                const roleReason = guardReason(u, 'role');
                const disableReason = guardReason(u, 'disable');
                const deleteReason = guardReason(u, 'delete');
                const resetReason = guardReason(u, 'reset');
                const editReason = guardReason(u, 'edit');
                return (
                  <tr key={u.id} className="border-t border-border">
                    <td className="px-3 py-2">
                      <p className="inline-flex items-center gap-1.5 font-medium text-ink-0">
                        {u.fullName || u.username}
                        {u.isProtected ? (
                          <span
                            title={t('adminUsers.badgeProtectedTitle')}
                            className="inline-flex items-center gap-0.5 rounded bg-warn/15 px-1 py-0.5 text-2xs font-medium uppercase tracking-wide text-warn"
                          >
                            <Lock className="h-2.5 w-2.5" />
                            {t('adminUsers.badgeProtected')}
                          </span>
                        ) : null}
                        {isCurrentUser(u) ? (
                          <span
                            title={t('adminUsers.badgeYouTitle')}
                            className="inline-flex items-center gap-0.5 rounded bg-accent/10 px-1 py-0.5 text-2xs font-medium uppercase tracking-wide text-accent"
                          >
                            {t('adminUsers.badgeYou')}
                          </span>
                        ) : null}
                      </p>
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-muted">
                      {u.username}
                    </td>
                    <td className="px-3 py-2 text-xs text-ink-1">
                      {u.email ?? (
                        <span className="text-muted italic">-</span>
                      )}
                      {u.emailVerified ? (
                        <span className="ml-1 inline-flex items-center gap-0.5 text-2xs text-success">
                          <ShieldCheck className="h-3 w-3" />
                          {t('adminUsers.emailVerified')}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      <select
                        value={role}
                        disabled={busy || roleReason !== null}
                        title={roleReason ?? undefined}
                        onChange={(e) =>
                          void setRole(u, e.target.value as OrgRole)
                        }
                        className="h-7 rounded border border-border bg-surface-1 px-1 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30 disabled:opacity-50"
                      >
                        <option value="viewer">viewer</option>
                        <option value="contributor">contributor</option>
                        <option value="admin">admin</option>
                        {role === 'guest' ? <option value="guest">guest</option> : null}
                      </select>
                    </td>
                    <td className="px-3 py-2 text-xs text-muted">
                      {u.lastSeenAt ? (
                        <span title={new Date(u.lastSeenAt).toISOString()}>
                          {fmt.relativeTime(u.lastSeenAt)}
                        </span>
                      ) : (
                        <span className="italic">
                          {t('adminUsers.lastLoginNever')}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      {u.enabled ? (
                        <span className="inline-flex items-center gap-1 rounded bg-success/10 px-1.5 py-0.5 text-2xs text-success">
                          {t('adminUsers.statusActive')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded bg-muted/20 px-1.5 py-0.5 text-2xs text-muted">
                          {t('adminUsers.statusDisabled')}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => setViewingAccess(u)}
                          disabled={busy}
                          title={t('adminUsers.actionAccessTitle')}
                          className="inline-flex h-7 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                        >
                          <Eye className="h-3 w-3" />
                          {t('adminUsers.actionAccess')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditing(u)}
                          disabled={busy || editReason !== null}
                          title={editReason ?? t('adminUsers.actionEditTitle')}
                          className="inline-flex h-7 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                        >
                          <Pencil className="h-3 w-3" />
                          {t('common.edit')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void sendReset(u)}
                          disabled={busy || resetReason !== null}
                          title={
                            resetReason ?? t('adminUsers.actionResetTitle')
                          }
                          className="inline-flex h-7 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-2xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                        >
                          {busy ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <KeyRound className="h-3 w-3" />
                          )}
                          {t('adminUsers.actionReset')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void setEnabled(u, !u.enabled)}
                          disabled={busy || disableReason !== null}
                          title={
                            disableReason ??
                            (u.enabled
                              ? t('adminUsers.actionDisableTitle')
                              : t('adminUsers.actionEnableTitle'))
                          }
                          className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-surface-1 text-muted hover:bg-surface-2 hover:text-ink-1 disabled:opacity-50"
                        >
                          <UserMinus className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void removeUser(u)}
                          disabled={busy || deleteReason !== null}
                          title={
                            deleteReason ?? t('adminUsers.actionDeleteTitle')
                          }
                          className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-surface-1 text-muted hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {inviteOpen ? (
        <InviteUserDialog
          onClose={() => setInviteOpen(false)}
          onInvited={onInvited}
        />
      ) : null}

      {editing ? (
        <EditUserDialog
          user={editing}
          onClose={() => setEditing(null)}
          onSaved={onEdited}
        />
      ) : null}

      {viewingAccess ? (
        <UserAccessDialog
          userId={viewingAccess.id}
          username={viewingAccess.username}
          onClose={() => setViewingAccess(null)}
        />
      ) : null}

      {deleteWithItems ? (
        <ReassignOwnerDialog
          heading={t('adminUsers.reassignHeading', {
            username: deleteWithItems.user.username,
          })}
          subheading={t('adminUsers.reassignSubheading', {
            count: deleteWithItems.items.length,
          })}
          excludeUserIds={[deleteWithItems.user.id]}
          saving={working === deleteWithItems.user.id}
          onClose={() => setDeleteWithItems(null)}
          onSubmit={reassignAndDelete}
        />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------

interface InviteDialogProps {
  onClose: () => void;
  onInvited: (created: AdminUserRow) => void;
}

function InviteUserDialog({ onClose, onInvited }: InviteDialogProps) {
  const t = useT();
  const alert = useAlert();
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [orgRole, setOrgRole] = useState<OrgRole>('viewer');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (username.trim().length < 2) {
      setError(t('adminUsers.invite.errUsernameMin'));
      return;
    }
    if (!email.includes('@')) {
      setError(t('adminUsers.invite.errEmailInvalid'));
      return;
    }
    setSubmitting(true);
    let res: Response;
    try {
      res = await fetch('/api/portal/admin/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: username.trim(),
          email: email.trim(),
          firstName: firstName.trim() || undefined,
          lastName: lastName.trim() || undefined,
          orgRole,
          sendSetupEmail: true,
        }),
      });
    } catch (err) {
      // Without this the dialog's buttons stayed disabled after a
      // dropped connection.
      setSubmitting(false);
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSubmitting(false);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      setError(
        res.status === 409
          ? t(inviteConflictKey(body))
          : res.status === 502
            ? t('adminUsers.invite.errUpstream')
            : t('adminUsers.invite.errInviteFailed', {
                status: String(res.status),
              }),
      );
      return;
    }
    const created = (await res.json()) as AdminUserRow;
    // setupEmailError means: user exists in Keycloak, but password-
    // setup email could not be sent (usually realm SMTP misconfigured).
    // Confirm with the admin so they're not surprised when the user
    // says "I didn't get an email". The user row is still added.
    if (created.setupEmailError) {
      await alert({
        title: t('adminUsers.invite.alertEmailFailedTitle'),
        tone: 'warn',
        message: t('adminUsers.invite.alertEmailFailedMessage'),
      });
    }
    onInvited(created);
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent size="md" className="p-4">
      <form
        onSubmit={submit}
        className="space-y-3"
      >
        <div className="flex items-center gap-2 pr-8">
          <UserPlus className="h-5 w-5 text-accent" />
          <DialogTitle className="text-lg font-semibold">
            {t('adminUsers.invite.title')}
          </DialogTitle>
        </div>
        <DialogDescription className="text-xs">
          {t('adminUsers.invite.description', {
            emphasis: t('adminUsers.invite.descriptionEmphasis'),
          })}
        </DialogDescription>

        <label className="block text-xs">
          <span className="mb-1 block uppercase tracking-wide text-muted">
            {t('adminUsers.invite.labelUsername')}
          </span>
          <input
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="alice"
            required
            className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 font-mono text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
        </label>
        <label className="block text-xs">
          <span className="mb-1 block uppercase tracking-wide text-muted">
            {t('adminUsers.invite.labelEmail')}
          </span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="alice@example.com"
            required
            className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs">
            <span className="mb-1 block uppercase tracking-wide text-muted">
              {t('adminUsers.invite.labelFirstName')}
            </span>
            <input
              type="text"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
          </label>
          <label className="block text-xs">
            <span className="mb-1 block uppercase tracking-wide text-muted">
              {t('adminUsers.invite.labelLastName')}
            </span>
            <input
              type="text"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
          </label>
        </div>
        <label className="block text-xs">
          <span className="mb-1 block uppercase tracking-wide text-muted">
            {t('adminUsers.invite.labelRole')}
          </span>
          <select
            value={orgRole}
            onChange={(e) => setOrgRole(e.target.value as OrgRole)}
            className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          >
            <option value="viewer">{t('adminUsers.invite.roleViewer')}</option>
            <option value="contributor">
              {t('adminUsers.invite.roleContributor')}
            </option>
            <option value="admin">{t('adminUsers.invite.roleAdmin')}</option>
          </select>
        </label>

        {error ? (
          <p className="text-xs text-danger" role="alert">
            {error}
          </p>
        ) : null}

        <DialogFooter className="border-0 bg-transparent px-0 py-0">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="h-9 rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <MailPlus className="h-3.5 w-3.5" />
            )}
            {t('adminUsers.invite.sendInvite')}
          </button>
        </DialogFooter>
      </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------

interface EditDialogProps {
  user: AdminUserRow;
  onClose: () => void;
  onSaved: (updated: AdminUserRow) => void;
}

/**
 * Inline edit dialog for admin-side user mutations. Username is
 * intentionally immutable: Keycloak supports renames but downstream
 * item.createdById references are keyed by user id anyway, and letting
 * admins rename usernames invites impersonation footguns. Email and
 * display name are the common "please update my record" fields.
 */
function EditUserDialog({ user, onClose, onSaved }: EditDialogProps) {
  const t = useT();
  const [email, setEmail] = useState(user.email ?? '');
  const [firstName, setFirstName] = useState(user.firstName ?? '');
  const [lastName, setLastName] = useState(user.lastName ?? '');
  const [orgRole, setOrgRole] = useState<OrgRole>(
    (user.attributes?.org_role?.[0] as OrgRole | undefined) ?? 'viewer',
  );
  const [enabled, setEnabled] = useState(Boolean(user.enabled));
  const [autoDisableAt, setAutoDisableAt] = useState<string | null>(
    user.autoDisableAt ?? null,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!email.includes('@')) {
      setError(t('adminUsers.invite.errEmailInvalid'));
      return;
    }
    // Only send fields that actually changed. Keycloak tolerates full
    // PUTs, but narrowing the patch makes audit logs much easier to
    // read and avoids accidental clobbers when we add fields later.
    const patch: Record<string, unknown> = {};
    if (email.trim() !== (user.email ?? '')) patch.email = email.trim();
    if (firstName.trim() !== (user.firstName ?? ''))
      patch.firstName = firstName.trim();
    if (lastName.trim() !== (user.lastName ?? ''))
      patch.lastName = lastName.trim();
    if (
      orgRole !==
      ((user.attributes?.org_role?.[0] as OrgRole | undefined) ?? 'viewer')
    ) {
      patch.orgRole = orgRole;
    }
    if (enabled !== Boolean(user.enabled)) patch.enabled = enabled;
    if (autoDisableAt !== (user.autoDisableAt ?? null)) {
      patch.autoDisableAt = autoDisableAt;
    }

    if (Object.keys(patch).length === 0) {
      // Nothing to save: just close. Avoids spurious PATCH round-trips
      // that would re-render the row with an identical "updated" flash.
      onClose();
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(`/api/portal/admin/users/${user.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        setError(
          t('adminUsers.edit.errSaveFailed', {
            status: String(res.status),
            detail: await res.text().catch(() => ''),
          }),
        );
        return;
      }
      const updated = (await res.json()) as AdminUserRow;
      onSaved(updated);
    } catch (err) {
      setError(
        (err as Error).message || t('adminUsers.edit.errSaveFailedGeneric'),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent size="md" className="p-4">
      <form
        onSubmit={submit}
        className="space-y-3"
      >
        <div className="flex items-center gap-2 pr-8">
          <Pencil className="h-5 w-5 text-accent" />
          <DialogTitle className="text-lg font-semibold">
            {t('adminUsers.edit.title')}
          </DialogTitle>
        </div>
        <DialogDescription className="text-xs">
          {t('adminUsers.edit.description', { username: user.username })}
        </DialogDescription>

        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs">
            <span className="mb-1 block uppercase tracking-wide text-muted">
              {t('adminUsers.edit.labelFirstName')}
            </span>
            <input
              type="text"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
          </label>
          <label className="block text-xs">
            <span className="mb-1 block uppercase tracking-wide text-muted">
              {t('adminUsers.edit.labelLastName')}
            </span>
            <input
              type="text"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
          </label>
        </div>

        <label className="block text-xs">
          <span className="mb-1 block uppercase tracking-wide text-muted">
            {t('adminUsers.edit.labelEmail')}
          </span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
          {user.emailVerified && email.trim() !== (user.email ?? '') ? (
            <span className="mt-1 block text-2xs text-warn">
              {t('adminUsers.edit.emailChangeWarning')}
            </span>
          ) : null}
        </label>

        <label className="block text-xs">
          <span className="mb-1 block uppercase tracking-wide text-muted">
            {t('adminUsers.edit.labelRole')}
          </span>
          <select
            value={orgRole}
            onChange={(e) => setOrgRole(e.target.value as OrgRole)}
            className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          >
            <option value="viewer">viewer</option>
            <option value="contributor">contributor</option>
            <option value="admin">admin</option>
            {orgRole === 'guest' ? <option value="guest">guest</option> : null}
          </select>
        </label>

        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-border text-accent focus:ring-accent/30"
          />
          <span className="text-ink-1">
            {t('adminUsers.edit.accountActive')}{' '}
            <span className="text-muted">
              {t('adminUsers.edit.accountActiveHint')}
            </span>
          </span>
        </label>

        {/* Auto-disable (#85). Sets a hard end-date on the
            account; auth-sync rejects requests once the date
            passes and the housekeeping cron flips Keycloak's
            enabled flag in bulk. Refused for org admins to
            avoid lockout (the picker is hidden when the role
            is admin). */}
        {orgRole !== 'admin' ? (
          <div className="text-xs">
            <span className="mb-1 block uppercase tracking-wide text-muted">
              {t('adminUsers.edit.autoDisableLabel')}
            </span>
            <ShareExpiryPicker
              value={autoDisableAt}
              onChange={(next) => setAutoDisableAt(next)}
              variant="full"
            />
            <p className="mt-1 text-2xs text-muted">
              {t('adminUsers.edit.autoDisableHint')}
            </p>
          </div>
        ) : null}

        <CapabilitiesSection userId={user.id} role={orgRole} />

        {error ? (
          <p className="text-xs text-danger" role="alert">
            {error}
          </p>
        ) : null}

        <DialogFooter className="border-0 bg-transparent px-0 py-0">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="h-9 rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            {t('adminUsers.edit.saveChanges')}
          </button>
        </DialogFooter>
      </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------
// Capabilities section
// ---------------------------------------------------------------

interface CapabilityRow {
  capability: string;
  baseline: boolean;
  effective: boolean;
  /** False when the API does not check this capability yet. */
  enforced?: boolean;
  override: {
    enabled: boolean;
    note: string | null;
    grantedBy: string;
    grantedAt: string;
  } | null;
}

interface CapabilityListResponse {
  rows: CapabilityRow[];
  effective: string[];
}

/**
 * Effective capability set for a user, with per-capability overrides
 * layered on top of the role baseline. Toggling a row syncs to the
 * server immediately (POST upsert / DELETE) and then re-renders from
 * the fresh response so the override badges stay accurate.
 *
 * `role` is read from the parent dialog's draft state so the
 * baseline column updates live as the admin flips the role
 * dropdown above. The actual role change does not persist until the
 * dialog's Save button fires; while the role is in flux, baselines
 * shown here are the prospective ones.
 */
function CapabilitiesSection({
  userId,
  role,
}: {
  userId: string;
  role: OrgRole;
}) {
  const t = useT();
  const [rows, setRows] = useState<CapabilityRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch(
        `/api/portal/admin/users/${userId}/capabilities`,
      );
      if (!res.ok) {
        setError(
          t('adminUsers.capabilities.errLoad', { status: String(res.status) }),
        );
        return;
      }
      const body = (await res.json()) as CapabilityListResponse;
      setRows(body.rows);
    } catch (err) {
      setError(
        (err as Error).message ?? t('adminUsers.capabilities.errLoadGeneric'),
      );
    }
  }, [userId, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The API computes baseline against the user's persisted role. If
  // the admin is mid-edit and has changed the dropdown, recompute the
  // visible baseline column locally so the row matches the role they
  // are about to save. (The list endpoint will catch up after Save.)
  const localBaselines = useMemo(() => {
    if (!rows) return null;
    // Defend against an unknown role string flowing in from a stale
    // Keycloak attribute (e.g. legacy 'publisher' before #69's
    // rename). An unknown role has no baselines so we fall back to
    // an empty set, which keeps `has()` from throwing and lets the
    // server-supplied row.baseline drive the rendering instead.
    const baselines = ROLE_BASELINES_LOCAL[role] ?? new Set<string>();
    return new Map(
      rows.map((r) => [r.capability, baselines.has(r.capability)]),
    );
  }, [rows, role]);

  async function applyToggle(row: CapabilityRow) {
    setBusy(row.capability);
    setError(null);
    try {
      // The server works out the effective value from the SAVED role,
      // so the decision uses its baseline. The draft role's baseline
      // (localBaselines) is for display only: deciding with it sent a
      // DELETE for an override that did not exist while a role change
      // was pending, and the box snapped back with no message.
      const baseline = row.baseline;
      const newEffective = !row.effective;
      // If the new desired state matches the baseline, the row should
      // not have an override at all. Otherwise upsert the override.
      const url = `/api/portal/admin/users/${userId}/capabilities`;
      let res: Response;
      if (newEffective === baseline) {
        res = await fetch(`${url}/${row.capability}`, { method: 'DELETE' });
      } else {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            capability: row.capability,
            enabled: newEffective,
          }),
        });
      }
      if (!res.ok) {
        setError(
          t('adminUsers.capabilities.errSave', { status: String(res.status) }),
        );
        return;
      }
      const body = (await res.json()) as CapabilityListResponse;
      setRows(body.rows);
    } catch (err) {
      setError(
        (err as Error).message ?? t('adminUsers.capabilities.errSaveGeneric'),
      );
    } finally {
      setBusy(null);
    }
  }

  async function resetToBaseline(capability: string) {
    setBusy(capability);
    setError(null);
    try {
      const res = await fetch(
        `/api/portal/admin/users/${userId}/capabilities/${capability}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        setError(
          t('adminUsers.capabilities.errReset', { status: String(res.status) }),
        );
        return;
      }
      const body = (await res.json()) as CapabilityListResponse;
      setRows(body.rows);
    } catch (err) {
      setError(
        (err as Error).message ?? t('adminUsers.capabilities.errResetGeneric'),
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <fieldset className="space-y-2 rounded-md border border-border bg-surface-0 p-2">
      <legend className="px-1 text-xs uppercase tracking-wide text-muted">
        {t('adminUsers.capabilities.legend')}
      </legend>
      {!rows ? (
        <p className="text-xs text-muted">
          {t('adminUsers.capabilities.loading')}
        </p>
      ) : (
        <ul className="space-y-1">
          {rows
            // A capability no route checks yet would be a switch that
            // does nothing. Keep an old override visible so it can be
            // reset.
            .filter((row) => row.enforced !== false || row.override !== null)
            .map((row) => {
            const baseline =
              localBaselines?.get(row.capability) ?? row.baseline;
            const overridden = row.override !== null;
            return (
              <li
                key={row.capability}
                className="flex items-center gap-2 text-xs"
              >
                <input
                  type="checkbox"
                  checked={row.effective}
                  disabled={busy !== null}
                  onChange={() => void applyToggle(row)}
                  className="h-3.5 w-3.5 rounded border-border text-accent focus:ring-accent/30"
                  aria-label={row.capability}
                />
                <span className="flex-1 font-mono text-2xs text-ink-1">
                  {row.capability}
                </span>
                {overridden ? (
                  <span
                    className={
                      row.effective
                        ? 'rounded bg-success/15 px-1.5 py-0.5 text-2xs font-medium text-success'
                        : 'rounded bg-danger/15 px-1.5 py-0.5 text-2xs font-medium text-danger'
                    }
                  >
                    {row.effective
                      ? t('adminUsers.capabilities.overrideGranted')
                      : t('adminUsers.capabilities.overrideRevoked')}
                  </span>
                ) : (
                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-2xs font-medium text-muted">
                    {baseline
                      ? t('adminUsers.capabilities.baseline')
                      : t('adminUsers.capabilities.notGranted')}
                  </span>
                )}
                {overridden ? (
                  <button
                    type="button"
                    title={t('adminUsers.capabilities.resetTitle')}
                    disabled={busy !== null}
                    onClick={() => void resetToBaseline(row.capability)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink-1 disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <span className="h-6 w-6" aria-hidden="true" />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error ? (
        <p className="text-2xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <p className="text-2xs text-muted">
        {t('adminUsers.capabilities.footnote')}
      </p>
    </fieldset>
  );
}

/**
 * Local mirror of the API's role baselines. Kept in sync with
 * apps/portal-api/src/auth/capabilities.ts. When adding a new
 * capability, update both. (The full list also lives in
 * docs/handoff/per-user-capability-overrides.md.)
 */
const ROLE_BASELINES_LOCAL: Record<OrgRole, Set<string>> = {
  guest: new Set(['can_view_public_items']),
  viewer: new Set(['can_view_public_items']),
  contributor: new Set([
    'can_view_public_items',
    'can_publish_items',
    'can_share_items',
    'can_edit_own_items',
  ]),
  admin: new Set([
    'can_view_public_items',
    'can_publish_items',
    'can_share_items',
    'can_edit_own_items',
    'can_edit_any_item',
    'can_manage_users',
    'can_edit_branding',
    'can_manage_basemaps',
    'can_disable_users',
    'can_run_housekeeping',
  ]),
};
