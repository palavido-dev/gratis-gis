// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { DirectoryGroupPicker, type DirectoryGroup } from './directory-group-picker';
import { Notice } from './sign-in-ui';

interface AdminImpact {
  username: string;
  fullName: string;
  /** The admin looking at this page. */
  isYou?: boolean;
}

type ProviderState = 'signed-in' | 'linked' | 'never';
interface AdminRow extends AdminImpact {
  status?: string;
  provider?: ProviderState;
}

/** Admins who stay admin but have no accepted sign-in through the provider, by what is known about them. */
function unprovenOf(list: AdminRow[] | undefined, state: ProviderState): string[] {
  return namesOf((list ?? []).filter((a) => a.status === 'keeps' && a.provider === state));
}

function namesOf(list: AdminImpact[] | undefined): string[] {
  return (list ?? [])
    .filter((a) => a.isYou !== true).map((a) => (a.fullName && a.fullName !== a.username ? `${a.fullName} (${a.username})` : a.username));
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Name lookups already asked for in this page view, so a row change does not ask again. */
const asked = new Set<string>();

export type MappableRole = 'guest' | 'viewer' | 'contributor' | 'admin';

export interface GroupMapping {
  claim: string;
  defaultRole: Exclude<MappableRole, 'admin'>;
  adminConfirmed: boolean;
  mappings: Array<{ group: string; role: MappableRole }>;
}

/**
 * Map one sign-in method's provider groups to portal roles. Applied on
 * every sign-in: the highest mapped role wins and people in no mapped
 * group get the default role. A mapping to admin needs a ticked
 * confirmation.
 */
export function GroupMappingEditor({
  alias,
  initial,
  onSaved,
  seen = [],
  embedded = false,
  microsoft = false,
}: {
  alias: string;
  initial: GroupMapping | null;
  onSaved: (mapping: GroupMapping | null) => void;
  /** Groups the provider has reported at sign-in, offered as suggestions. */
  seen?: Array<{ id: string; label: string | null }>;
  /** Shown open inside a step card, with no "edit" link of its own. */
  embedded?: boolean;
  /** A Microsoft Entra method: offer to look groups up by name. */
  microsoft?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(embedded);
  const [claim, setClaim] = useState(initial?.claim ?? 'groups');
  const [defaultRole, setDefaultRole] = useState<GroupMapping['defaultRole']>(
    initial?.defaultRole ?? 'viewer',
  );
  const [rows, setRows] = useState<GroupMapping['mappings']>(
    initial?.mappings ?? [{ group: '', role: initial?.defaultRole ?? 'viewer' }],
  );
  const [confirmAdmin, setConfirmAdmin] = useState(initial?.adminConfirmed ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [outside, setOutside] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<'save' | 'off' | null>(null);
  const [includesYou, setIncludesYou] = useState(false);
  const [gaining, setGaining] = useState<string[]>([]);
  const [gainsUnknown, setGainsUnknown] = useState(false);
  const [linkedOnly, setLinkedOnly] = useState<string[]>([]);
  const [neverSignedIn, setNeverSignedIn] = useState<string[]>([]);
  const [onlyEmergency, setOnlyEmergency] = useState(false);
  const [names, setNames] = useState<Record<string, string>>({});

  const mapsAdmin = rows.some((r) => r.role === 'admin');
  const base = `/api/portal/admin/security/oidc/${encodeURIComponent(alias)}/group-mapping`;
  const field = 'rounded-md border border-border bg-surface-0 px-2 py-1.5 text-sm text-ink-0';

  /** Put a group picked by name into the first empty row (or a new one), and remember its name for the list. */
  function pickGroup(g: DirectoryGroup) {
    setRows((prev) => {
      // A picked group starts with the role for people in no mapped group, never a bigger one.
      const at = prev.findIndex((r) => r.group.trim() === '');
      if (at >= 0) return prev.map((r, j) => (j === at ? { group: g.id, role: defaultRole } : r));
      return [...prev, { group: g.id, role: defaultRole }];
    });
    setNames((prev) => ({ ...prev, [g.id]: g.name }));
    // Keep the name for later (best effort): the roles list then shows it instead of the ID.
    void fetch(`/api/portal/admin/security/oidc/${encodeURIComponent(alias)}/groups-seen/${encodeURIComponent(g.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: g.name, add: true }),
    }).catch(() => undefined);
  }

  // Rows whose group is a pasted ID with no known name: ask Microsoft for the names, once, quietly.
  const unnamed = rows.map((r) => r.group.trim().toLowerCase()).filter((id) => GUID.test(id) && names[id] === undefined && !seen.some((g) => g.id.toLowerCase() === id && g.label));
  const unnamedKey = [...new Set(unnamed)].slice(0, 20).join(',');
  useEffect(() => {
    if (!microsoft || !open || unnamedKey === '' || asked.has(unnamedKey)) return;
    asked.add(unnamedKey);
    void fetch(`/api/portal/admin/security/oidc/${encodeURIComponent(alias)}/directory-groups/names?ids=${unnamedKey}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { ok?: boolean; names?: Record<string, string> } | null) => {
        if (body?.ok && body.names) setNames((prev) => ({ ...body.names, ...prev }));
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [microsoft, open, unnamedKey, alias]);

  function nameOf(id: string): string | null {
    const key = id.trim();
    return names[key] ?? names[key.toLowerCase()] ?? seen.find((g) => g.id === key)?.label ?? null;
  }

  function showImpact(body: {
    adminImpact?: AdminImpact[];
    gains?: AdminImpact[];
    gainsUnknown?: boolean;
    admins?: AdminRow[];
    onlyEmergency?: boolean;
  }) {
    setOutside(namesOf(body.adminImpact));
    setGaining(namesOf(body.gains));
    setGainsUnknown(body.gainsUnknown === true);
    setLinkedOnly(unprovenOf(body.admins, 'linked'));
    setNeverSignedIn(unprovenOf(body.admins, 'never'));
    setOnlyEmergency(body.onlyEmergency === true);
  }

  async function save(confirmChanges = false) {
    setBusy(true);
    setError(null);
    setSaved(false);
    setConfirm(null);
    try {
      const res = await fetch(base, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          claim,
          defaultRole,
          mappings: rows.filter((r) => r.group.trim() !== ''),
          confirmAdmin: mapsAdmin && confirmAdmin,
          confirmAdminChanges: confirmChanges,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
        groupMapping?: GroupMapping;
        code?: string;
        includesYou?: boolean;
        adminImpact?: AdminImpact[];
        gains?: AdminImpact[];
        gainsUnknown?: boolean;
        admins?: AdminRow[];
        onlyEmergency?: boolean;
      };
      if (res.status === 409 && body.code === 'admin_change_needs_confirm') {
        showImpact(body);
        setConfirm('save');
        setIncludesYou(body.includesYou === true);
        return;
      }
      if (!res.ok || !body.groupMapping) {
        setError(body.message || t('adminSecurity.gmErrSave'));
        return;
      }
      setOutside(namesOf(body.adminImpact));
      setGaining(namesOf(body.gains));
      setLinkedOnly([]);
      setNeverSignedIn([]);
      setOnlyEmergency(false);
      setIncludesYou(false);
      onSaved(body.groupMapping);
      setSaved(true);
    } catch {
      setError(t('adminSecurity.gmErrSave'));
    } finally {
      setBusy(false);
    }
  }

  async function turnOff(confirmChanges = false) {
    setBusy(true);
    setError(null);
    setConfirm(null);
    const res = await fetch(`${base}?confirmAdminChanges=${confirmChanges ? 'true' : 'false'}`, { method: 'DELETE' }).catch(
      () => null,
    );
    setBusy(false);
    if (res && res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
        code?: string;
        includesYou?: boolean;
        adminImpact?: AdminImpact[];
        gains?: AdminImpact[];
        gainsUnknown?: boolean;
        admins?: AdminRow[];
        onlyEmergency?: boolean;
      };
      if (body.code === 'admin_change_needs_confirm') {
        showImpact(body);
        setIncludesYou(body.includesYou === true);
        setConfirm('off');
        return;
      }
      setError(body.message || t('adminSecurity.gmErrSave'));
      return;
    }
    if (!res || !res.ok) {
      setError(t('adminSecurity.gmErrSave'));
      return;
    }
    setRows([{ group: '', role: defaultRole }]);
    setConfirmAdmin(false);
    onSaved(null);
  }

  const impactLines = (
    <>
      {includesYou && outside.length === 0 ? <p className="mt-2">{t('adminSignIn.rolesLoseYou')}</p> : null}
      {includesYou && outside.length > 0 ? (
        <p className="mt-2">{t('adminSignIn.rolesLoseYouOthers', { names: outside.join(', ') })}</p>
      ) : null}
      {!includesYou && outside.length > 0 ? (
        <p className="mt-2">{t('adminSignIn.rolesLoseOthers', { names: outside.join(', ') })}</p>
      ) : null}
      {gaining.length > 0 ? <p className="mt-2">{t('adminSignIn.rolesGain', { names: gaining.join(', ') })}</p> : null}
      {gainsUnknown ? <p className="mt-2">{t('adminSecurity.gmGainsUnknown')}</p> : null}
      {linkedOnly.length > 0 ? <p className="mt-2">{t('adminSecurity.gmLinkedNotSignedIn', { names: linkedOnly.join(', ') })}</p> : null}
      {neverSignedIn.length > 0 ? <p className="mt-2">{t('adminSecurity.gmNeverSignedIn', { names: neverSignedIn.join(', ') })}</p> : null}
      {onlyEmergency ? <p className="mt-2">{t('adminSecurity.gmOnlyEmergency')}</p> : null}
      {confirm !== null && !includesYou && !onlyEmergency && outside.length === 0 && gaining.length === 0 && linkedOnly.length === 0 && neverSignedIn.length === 0 ? (
        <p className="mt-2">{t('adminSecurity.gmLoseOthers')}</p>
      ) : null}
    </>
  );

  return (
    <div className="mt-2 text-sm">
      {embedded ? null : (
        <button type="button" className="text-accent underline" onClick={() => setOpen((v) => !v)}>
          {initial ? t('adminSecurity.gmEdit') : t('adminSecurity.gmSetUp')}
        </button>
      )}
      {open ? (
        <div className="mt-2 space-y-3 rounded-md border border-border bg-surface-0 p-3">
          <p className="text-ink-1">{embedded ? t('adminSignIn.rolesGroupsHelp') : t('adminSecurity.gmIntro')}</p>
          <datalist id={`seen-${alias}`}>
            {seen.map((g) => (
              <option key={g.id} value={g.id}>
                {g.label ?? ''}
              </option>
            ))}
          </datalist>
          <details>
            <summary className="cursor-pointer text-accent">{t('adminSignIn.advanced')}</summary>
            <label className="mt-2 block text-ink-0">
              {t('adminSecurity.gmClaim')}
              <input
                className={`${field} mt-1 block w-full`}
                value={claim}
                onChange={(e) => setClaim(e.target.value)}
              />
            </label>
            <p className="mt-1 text-xs text-ink-1">{t('adminSecurity.gmClaimHelp')}</p>
          </details>
          <ul className="space-y-2">
            {rows.map((row, i) => (
              <li key={i} className="flex flex-wrap items-center gap-2">
                <input
                  className={`${field} min-w-0 flex-1`}
                  aria-label={t('adminSecurity.gmGroup')}
                  placeholder={t('adminSecurity.gmGroup')}
                  list={`seen-${alias}`}
                  value={row.group}
                  onChange={(e) =>
                    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, group: e.target.value } : r)))
                  }
                />
                <select
                  className={field}
                  aria-label={t('adminSecurity.gmRole')}
                  value={row.role}
                  onChange={(e) =>
                    setRows((prev) =>
                      prev.map((r, j) => (j === i ? { ...r, role: e.target.value as MappableRole } : r)),
                    )
                  }
                >
                  <option value="guest">{t('adminSecurity.roleGuest')}</option>
                  <option value="viewer">{t('adminSecurity.roleViewer')}</option>
                  <option value="contributor">{t('adminSecurity.roleContributor')}</option>
                  <option value="admin">{t('adminSecurity.roleAdmin')}</option>
                </select>
                <button
                  type="button"
                  className="text-accent underline"
                  onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
                >
                  {t('adminSecurity.remove')}
                </button>
                {nameOf(row.group) ? <span className="basis-full text-sm text-ink-0">{nameOf(row.group)}</span> : null}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
            <button
              type="button"
              className="text-accent underline"
              onClick={() => setRows((prev) => [...prev, { group: '', role: defaultRole }])}
            >
              {t('adminSecurity.gmAdd')}
            </button>
            {microsoft ? (
              <DirectoryGroupPicker
                alias={alias}
                onPick={pickGroup}
                picked={new Set(rows.map((r) => r.group.trim()))}
              />
            ) : null}
          </div>
          <label className="block text-ink-0">
            {t('adminSecurity.gmDefault')}
            <select
              className={`${field} mt-1 block`}
              value={defaultRole}
              onChange={(e) => setDefaultRole(e.target.value as GroupMapping['defaultRole'])}
            >
              <option value="guest">{t('adminSecurity.roleGuest')}</option>
              <option value="viewer">{t('adminSecurity.roleViewer')}</option>
              <option value="contributor">{t('adminSecurity.roleContributor')}</option>
            </select>
          </label>
          <p className="text-xs text-ink-1">{t('adminSecurity.gmDefaultHelp')}</p>
          {mapsAdmin ? (
            <label className="flex items-start gap-2 text-ink-0">
              <input
                type="checkbox"
                className="mt-1"
                checked={confirmAdmin}
                onChange={(e) => setConfirmAdmin(e.target.checked)}
              />
              {t('adminSecurity.gmConfirmAdmin')}
            </label>
          ) : null}
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={busy || (mapsAdmin && !confirmAdmin)}
              onClick={() => void save(false)}
              className="rounded-md bg-accent px-3 py-1.5 text-accent-foreground disabled:opacity-50"
            >
              {busy ? t('adminSecurity.gmSaving') : t('adminSecurity.gmSave')}
            </button>
            {initial ? (
              <button type="button" disabled={busy} className="text-accent underline" onClick={() => void turnOff(false)}>
                {t('adminSecurity.gmOff')}
              </button>
            ) : null}
            {saved ? (
              <span role="status" className="text-xs text-ink-1">
                {t('adminSecurity.gmSaved')}
              </span>
            ) : null}
          </div>
          {confirm !== null ? (
            <Notice tone="warn">
              <p className="font-semibold">{t('adminSignIn.rolesCheckTitle')}</p>
              {impactLines}
              <button
                type="button"
                disabled={busy}
                onClick={() => void (confirm === 'off' ? turnOff(true) : save(true))}
                className="mt-3 rounded-md border border-border bg-surface-0 px-3 py-1.5 text-ink-0 disabled:opacity-50"
              >
                {t('adminSecurity.gmSaveAnyway')}
              </button>
            </Notice>
          ) : (
            <div>{impactLines}</div>
          )}
          {error ? <p className="text-ink-0">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
