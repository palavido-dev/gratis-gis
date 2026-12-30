// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { Badge, DANGER, FIELD, Notice, PRIMARY, SECONDARY } from '../security/sign-in-ui';
import { flagKey, needsNewContact, type ServiceAccount, type ServiceKey } from './service-accounts-ui';

const API = '/api/portal/admin/service-accounts';

interface Person {
  id: string;
  username: string;
  fullName: string;
}

/** Search the organization's people and pick one. */
function PersonPicker({ label, value, onPick }: { label: string; value: Person | null; onPick: (p: Person | null) => void }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Person[]>([]);
  useEffect(() => {
    if (q.trim().length < 2) {
      setFound([]);
      return;
    }
    const handle = setTimeout(() => {
      void fetch(`/api/portal/users?q=${encodeURIComponent(q.trim())}`)
        .then((r) => (r.ok ? r.json() : []))
        .then((rows: Person[]) => setFound(rows.slice(0, 8)))
        .catch(() => setFound([]));
    }, 250);
    return () => clearTimeout(handle);
  }, [q]);
  return (
    <div className="mt-3">
      <label className="block text-sm text-ink-0">
        {label}
        {value ? (
          <span className="mt-1 flex items-center gap-2 text-sm">
            <b>{value.fullName}</b>
            <button type="button" className="underline" onClick={() => onPick(null)}>
              {t('adminService.change')}
            </button>
          </span>
        ) : (
          <input className={FIELD} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('adminService.searchPeople')} />
        )}
      </label>
      {!value && found.length > 0 ? (
        <ul className="mt-1 rounded-md border border-border">
          {found.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="block w-full px-3 py-1.5 text-left text-sm hover:bg-surface-1"
                onClick={() => {
                  onPick(p);
                  setQ('');
                  setFound([]);
                }}
              >
                {p.fullName} <span className="text-ink-1">({p.username})</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function when(iso: string | null, never: string): string {
  return iso === null ? never : new Date(iso).toLocaleDateString();
}

function AccountPanel({ a, onChanged }: { a: ServiceAccount; onChanged: () => void }) {
  const t = useT();
  const [keys, setKeys] = useState<ServiceKey[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [keyName, setKeyName] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [days, setDays] = useState('');
  const [contact, setContact] = useState<Person | null>(null);
  const [replaceKeys, setReplaceKeys] = useState(needsNewContact(a));
  const [deleting, setDeleting] = useState(false);
  const [owner, setOwner] = useState<Person | null>(null);
  const owns = a.ownedItems + a.ownedGroups > 0;

  const loadKeys = useCallback(async () => {
    const r = await fetch(`${API}/${a.id}/keys`).catch(() => null);
    setKeys(r && r.ok ? ((await r.json()) as ServiceKey[]) : []);
  }, [a.id]);
  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  async function call(path: string, method: string, body?: unknown): Promise<Response | null> {
    setBusy(true);
    setError(null);
    const r = await fetch(`${API}/${a.id}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }).catch(() => null);
    setBusy(false);
    if (!r || !r.ok) {
      const j = (await r?.json().catch(() => null)) as { message?: string } | null;
      setError(j?.message ?? t('adminService.failed'));
      return null;
    }
    return r;
  }

  async function mint() {
    const exp = days.trim() === '' ? undefined : Number(days);
    const r = await call('/keys', 'POST', { name: keyName.trim(), readOnly, ...(exp !== undefined ? { expiresInDays: exp } : {}) });
    if (!r) return;
    const j = (await r.json()) as { token: string };
    setNewToken(j.token);
    setKeyName('');
    setDays('');
    await loadKeys();
    onChanged();
  }

  return (
    <div className="mt-3 border-t border-border pt-3">
      {error ? <Notice tone="bad">{error}</Notice> : null}
      {newToken ? (
        <Notice tone="ok">
          <p>{t('adminService.keyOnce')}</p>
          <p className="mt-1 break-all font-mono text-xs">{newToken}</p>
          <button type="button" className={`${SECONDARY} mt-2`} onClick={() => void navigator.clipboard?.writeText(newToken)}>
            {t('adminService.copy')}
          </button>
        </Notice>
      ) : null}

      <h4 className="mt-3 text-sm font-medium text-ink-0">{t('adminService.keys')}</h4>
      {keys === null ? (
        <p className="text-sm text-ink-1">{t('adminService.loading')}</p>
      ) : keys.length === 0 ? (
        <p className="text-sm text-ink-1">{t('adminService.noKeys')}</p>
      ) : (
        <ul className="mt-1 divide-y divide-border rounded-md border border-border">
          {keys.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
              <b>{k.name}</b>
              <span className="font-mono text-xs text-ink-1">{k.prefix}...</span>
              {k.readOnly ? <Badge>{t('adminService.readOnly')}</Badge> : null}
              {k.revokedAt ? <Badge tone="bad">{t('adminService.revoked')}</Badge> : null}
              <span className="text-xs text-ink-1">
                {t('adminService.lastUsed', { when: when(k.lastUsedAt, t('adminService.never')) })}
                {k.expiresAt ? ` · ${t('adminService.expires', { when: when(k.expiresAt, '') })}` : ''}
                {k.madeBy ? ` · ${t('adminService.madeBy', { name: k.madeBy.name })}` : ''}
              </span>
              {k.madeBy && !k.madeBy.active && !k.revokedAt ? <Badge tone="warn">{t('adminService.makerGone')}</Badge> : null}
              {!k.revokedAt ? (
                <button
                  type="button"
                  className="ml-auto underline disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void call(`/keys/${k.id}`, 'DELETE').then((r) => r && (loadKeys(), onChanged()))}
                >
                  {t('adminService.revoke')}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {!a.disabled ? (
        <div className="mt-3 rounded-md border border-border p-3">
          <h4 className="text-sm font-medium text-ink-0">{t('adminService.makeKey')}</h4>
          <label className="mt-2 block text-sm text-ink-0">
            {t('adminService.keyName')}
            <input className={FIELD} value={keyName} maxLength={80} onChange={(e) => setKeyName(e.target.value)} />
          </label>
          <label className="mt-2 flex items-center gap-2 text-sm text-ink-0">
            <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
            {t('adminService.readOnlyKey')}
          </label>
          <label className="mt-2 block text-sm text-ink-0">
            {t('adminService.expiryDays')}
            <input className={FIELD} type="number" min={1} max={730} value={days} onChange={(e) => setDays(e.target.value)} />
          </label>
          <p className="mt-1 text-xs text-ink-1">{t('adminService.expiryHelp')}</p>
          <button type="button" className={`${PRIMARY} mt-2`} disabled={busy || keyName.trim() === ''} onClick={() => void mint()}>
            {t('adminService.makeKeyButton')}
          </button>
        </div>
      ) : null}

      <div className="mt-3 rounded-md border border-border p-3">
        <h4 className="text-sm font-medium text-ink-0">{t('adminService.contactTitle')}</h4>
        <p className="mt-1 text-sm text-ink-1">
          {a.contact ? t('adminService.contactNow', { name: a.contact.name }) : t('adminService.contactNone')}
        </p>
        <PersonPicker label={t('adminService.newContact')} value={contact} onPick={setContact} />
        <label className="mt-2 flex items-start gap-2 text-sm text-ink-0">
          <input type="checkbox" className="mt-1" checked={replaceKeys} onChange={(e) => setReplaceKeys(e.target.checked)} />
          <span>{t('adminService.replaceKeys')}</span>
        </label>
        <button
          type="button"
          className={`${SECONDARY} mt-2`}
          disabled={busy || contact === null}
          onClick={() => void call('', 'PATCH', { contactId: contact!.id, revokeKeys: replaceKeys }).then((r) => r && (setContact(null), loadKeys(), onChanged()))}
        >
          {t('adminService.saveContact')}
        </button>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          className={SECONDARY}
          disabled={busy}
          onClick={() => void call('/disabled', 'PUT', { disabled: !a.disabled }).then((r) => r && (loadKeys(), onChanged()))}
        >
          {a.disabled ? t('adminService.switchOn') : t('adminService.switchOff')}
        </button>
        <button type="button" className={DANGER} onClick={() => setDeleting(!deleting)}>
          {t('adminService.delete')}
        </button>
      </div>
      {!a.disabled ? <p className="mt-1 text-xs text-ink-1">{t('adminService.switchOffHelp')}</p> : null}

      {deleting ? (
        <Notice tone="warn">
          <p>{t('adminService.deleteWarn')}</p>
          {owns ? (
            <>
              <p className="mt-1">{t('adminService.owns', { items: a.ownedItems, groups: a.ownedGroups })}</p>
              <PersonPicker label={t('adminService.newOwner')} value={owner} onPick={setOwner} />
            </>
          ) : null}
          <button
            type="button"
            className={`${DANGER} mt-2`}
            disabled={busy || (owns && owner === null)}
            onClick={() => void call('', 'DELETE', owner ? { newOwnerId: owner.id } : {}).then((r) => r && onChanged())}
          >
            {t('adminService.deleteConfirm')}
          </button>
        </Notice>
      ) : null}
    </div>
  );
}

export function ServiceAccountsView() {
  const t = useT();
  const [data, setData] = useState<{ accounts: ServiceAccount[]; lost: Array<{ id: string; name: string }> } | null | undefined>(undefined);
  const [open, setOpen] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [role, setRole] = useState<'viewer' | 'contributor'>('viewer');
  const [contact, setContact] = useState<Person | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await fetch(API).catch(() => null);
    setData(r && r.ok ? await r.json() : null);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setBusy(true);
    setError(null);
    const r = await fetch(API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), note: note.trim() === '' ? null : note.trim(), role, contactId: contact!.id }),
    }).catch(() => null);
    setBusy(false);
    if (!r || !r.ok) {
      setError(t('adminService.failed'));
      return;
    }
    const j = (await r.json()) as { id: string };
    setName('');
    setNote('');
    setContact(null);
    setOpen(j.id);
    await load();
  }

  async function restore(id: string) {
    const r = await fetch(`${API}/${id}/restore`, { method: 'POST' }).catch(() => null);
    if (!r || !r.ok) setError(t('adminService.failed'));
    await load();
  }

  if (data === undefined) return <p className="text-sm text-ink-1">{t('adminService.loading')}</p>;
  if (data === null) return <Notice tone="warn">{t('adminService.loadFailed')}</Notice>;

  return (
    <div>
      <Notice>{t('adminService.providerNote')}</Notice>
      {error ? <Notice tone="bad">{error}</Notice> : null}

      {data.lost.length > 0 ? (
        <Notice tone="warn">
          <p className="font-medium">{t('adminService.lostTitle')}</p>
          <p className="mt-1">{t('adminService.lostBody')}</p>
          <ul className="mt-2">
            {data.lost.map((l) => (
              <li key={l.id} className="flex items-center gap-2">
                <b>{l.name}</b>
                <button type="button" className={SECONDARY} onClick={() => void restore(l.id)}>
                  {t('adminService.restore')}
                </button>
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      <section className="mt-4 rounded-md border border-border p-4" aria-labelledby="svc-new">
        <h2 id="svc-new" className="text-base font-medium text-ink-0">
          {t('adminService.newTitle')}
        </h2>
        <label className="mt-2 block text-sm text-ink-0">
          {t('adminService.name')}
          <input className={FIELD} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="mt-2 block text-sm text-ink-0">
          {t('adminService.note')}
          <input className={FIELD} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
        </label>
        <label className="mt-2 block text-sm text-ink-0">
          {t('adminService.role')}
          <select className={FIELD} value={role} onChange={(e) => setRole(e.target.value as 'viewer' | 'contributor')}>
            <option value="viewer">{t('adminService.roleViewer')}</option>
            <option value="contributor">{t('adminService.roleContributor')}</option>
          </select>
        </label>
        <p className="mt-1 text-xs text-ink-1">{t('adminService.roleHelp')}</p>
        <PersonPicker label={t('adminService.contact')} value={contact} onPick={setContact} />
        <p className="mt-1 text-xs text-ink-1">{t('adminService.contactHelp')}</p>
        <button type="button" className={`${PRIMARY} mt-3`} disabled={busy || name.trim() === '' || contact === null} onClick={() => void create()}>
          {t('adminService.create')}
        </button>
      </section>

      <section className="mt-6" aria-labelledby="svc-list">
        <h2 id="svc-list" className="text-base font-medium text-ink-0">
          {t('adminService.listTitle')}
        </h2>
        {data.accounts.length === 0 ? <p className="mt-2 text-sm text-ink-1">{t('adminService.none')}</p> : null}
        <ul className="mt-2 space-y-3">
          {data.accounts.map((a) => (
            <li key={a.id} className="rounded-md border border-border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <b className="text-sm text-ink-0">{a.name}</b>
                <Badge>{a.role === 'contributor' ? t('adminService.roleContributorShort') : t('adminService.roleViewerShort')}</Badge>
                {a.disabled ? <Badge tone="bad">{t('adminService.off')}</Badge> : null}
                {a.flags.map((f) => (
                  <Badge key={f} tone="warn">
                    {t(flagKey(f))}
                  </Badge>
                ))}
                <button type="button" className="ml-auto text-sm underline" aria-expanded={open === a.id} onClick={() => setOpen(open === a.id ? null : a.id)}>
                  {open === a.id ? t('adminService.close') : t('adminService.manage')}
                </button>
              </div>
              <p className="mt-1 text-xs text-ink-1">
                {a.contact ? t('adminService.contactLine', { name: a.contact.name }) : t('adminService.contactNone')}
                {' · '}
                {t('adminService.keysLine', { n: a.activeKeys })}
                {' · '}
                {t('adminService.lastUsed', { when: when(a.lastUsedAt, t('adminService.never')) })}
              </p>
              {a.note ? <p className="mt-1 text-sm text-ink-1">{a.note}</p> : null}
              {open === a.id ? <AccountPanel a={a} onChanged={() => void load()} /> : null}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
