// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useConfirm } from '@/components/dialog-provider';
import { useT } from '@/lib/i18n/locale-context';

export type CustomDomain = {
  id: string;
  hostname: string;
  state: string;
  txtName: string;
  txtValue: string;
  cnameTarget: string;
  lastError: string | null;
  failingSince?: string | null;
  releaseAt?: string | null;
};

const STATUS_KEY: Record<string, string> = {
  pending: 'adminSecurity.domainsStatusPending',
  verified: 'adminSecurity.domainsStatusVerified',
  active: 'adminSecurity.domainsStatusActive',
  failed: 'adminSecurity.domainsStatusFailed',
};

/**
 * An org's own web addresses. Add one, copy the two DNS records to the
 * company that manages the domain. While an address is waiting for DNS
 * this page checks it on its own every 20 seconds (and Check now does it
 * at once), so the admin is told what to do and never has to wonder
 * whether anything is happening.
 */
const POLL_MS = 20_000;

function CopyButton({ value }: { value: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
      className="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-ink-0"
    >
      {done ? t('adminSecurity.domainsCopied') : t('adminSecurity.domainsCopy')}
    </button>
  );
}

export function CustomDomainsForm({ initial }: { initial: CustomDomain[] }) {
  const t = useT();
  const confirm = useConfirm();
  const [domains, setDomains] = useState(initial);
  const [hostname, setHostname] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<Record<string, number>>({});
  const domainsRef = useRef(domains);
  domainsRef.current = domains;
  const quiet = useRef(false);
  const polling = useRef(false);

  async function call(method: string, path: string, body?: unknown) {
    const init: RequestInit = { method };
    if (body) {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`/api/portal/admin/custom-domains${path}`, init);
    const data = (await res.json().catch(() => ({}))) as Partial<CustomDomain> & {
      message?: string;
    };
    if (!res.ok) throw new Error(data.message || t('adminSecurity.domainsErr'));
    return data as CustomDomain;
  }

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setNote(null);
    quiet.current = true;
    try {
      await fn();
    } catch (err) {
      setNote(err instanceof Error ? err.message : t('adminSecurity.domainsErr'));
    } finally {
      quiet.current = false;
      setBusy(null);
    }
  }

  // While any address waits for DNS, look again every 20 seconds. Quiet:
  // a failed look changes nothing on screen, and a hidden tab is skipped.
  const poll = useCallback(async () => {
    if (quiet.current || polling.current || document.visibilityState === 'hidden') return;
    polling.current = true;
    try {
      const waiting = domainsRef.current.filter((x) => x.state === 'pending');
      for (const w of waiting) {
        try {
          const res = await fetch(`/api/portal/admin/custom-domains/${w.id}/check`, {
            method: 'POST',
          });
          if (!res.ok) continue;
          const row = (await res.json()) as CustomDomain;
          setDomains((d) => d.map((x) => (x.id === w.id ? row : x)));
          setCheckedAt((c) => ({ ...c, [w.id]: Date.now() }));
        } catch {
          /* try again next time */
        }
      }
    } finally {
      polling.current = false;
    }
  }, []);
  const anyWaiting = domains.some((x) => x.state === 'pending');
  useEffect(() => {
    if (!anyWaiting) return;
    const id = setInterval(() => void poll(), POLL_MS);
    return () => clearInterval(id);
  }, [anyWaiting, poll]);

  const add = () =>
    run('add', async () => {
      const row = await call('POST', '', { hostname });
      setDomains((d) => [...d, row]);
      setHostname('');
    });
  const check = (id: string) =>
    run(id, async () => {
      const row = await call('POST', `/${id}/check`);
      setDomains((d) => d.map((x) => (x.id === id ? row : x)));
      setCheckedAt((c) => ({ ...c, [id]: Date.now() }));
    });
  const remove = async (id: string, hostname: string) => {
    const ok = await confirm({
      title: t('adminSecurity.domainsRemoveTitle'),
      message: t('adminSecurity.domainsRemoveBody', { domain: hostname }),
      variant: 'danger',
      confirmLabel: t('adminSecurity.domainsRemove'),
      cancelLabel: t('common.cancel'),
    });
    if (!ok) return;
    await run(id, async () => {
      await call('DELETE', `/${id}`);
      setDomains((d) => d.filter((x) => x.id !== id));
    });
  };

  const mono = 'break-all rounded bg-surface-0 px-2 py-1 font-mono text-xs text-ink-0';
  return (
    <section id="custom-domains" className="space-y-3 rounded-md border border-border bg-surface-1 p-4">
      <h2 className="text-sm font-semibold text-ink-0">{t('adminSecurity.domainsTitle')}</h2>
      <p className="text-sm text-ink-1">{t('adminSecurity.domainsIntro')}</p>
      {domains.length === 0 ? (
        <p className="text-sm text-ink-1">{t('adminSecurity.domainsEmpty')}</p>
      ) : null}
      <ul className="space-y-3">
        {domains.map((d) => (
          <li key={d.id} className="space-y-2 rounded-md border border-border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm text-ink-0">{d.hostname}</span>
              <span className="rounded-full border border-border px-2 py-0.5 text-xs text-ink-1">
                {t(STATUS_KEY[d.state] ?? 'adminSecurity.domainsStatusPending')}
              </span>
            </div>
            {d.state === 'pending' ? (
              <div className="space-y-2 rounded-md border border-border bg-surface-0 p-3 text-sm">
                <p className="font-medium text-ink-0">{t('adminSecurity.domainsNextTitle')}</p>
                <p className="text-ink-1">
                  {t('adminSecurity.domainsNextBody', { domain: d.hostname })}
                </p>
              </div>
            ) : null}
            {d.state === 'verified' || d.state === 'active' ? (
              <div className="space-y-2 rounded-md border border-border bg-surface-0 p-3 text-sm">
                <p className="font-medium text-ink-0">{t('adminSecurity.domainsLiveTitle')}</p>
                <p className="text-ink-1">
                  {t('adminSecurity.domainsLiveBody', { domain: d.hostname })}
                </p>
                <a
                  href={`https://${d.hostname}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block text-accent underline"
                >
                  {t('adminSecurity.domainsOpen', { domain: d.hostname })}
                </a>
              </div>
            ) : null}
            {d.state !== 'failed' ? (
              <div className="space-y-2 text-sm text-ink-1">
                <p className="font-medium text-ink-0">{t('adminSecurity.domainsStep1')}</p>
                <RecordRows type="CNAME" name={d.hostname} value={d.cnameTarget} mono={mono} />
                <p className="font-medium text-ink-0">{t('adminSecurity.domainsStep2')}</p>
                <RecordRows type="TXT" name={d.txtName} value={d.txtValue} mono={mono} />
              </div>
            ) : null}
            {d.state === 'pending' ? (
              <p className="text-xs text-ink-1">
                {t('adminSecurity.domainsWatching', {
                  time: checkedAt[d.id] ? new Date(checkedAt[d.id]!).toLocaleTimeString() : '-',
                })}
              </p>
            ) : null}
            {d.releaseAt ? (
              <p className="text-sm text-ink-0">
                {t('adminSecurity.domainsRelease', {
                  date: new Date(d.releaseAt).toLocaleDateString(),
                })}
              </p>
            ) : null}
            {d.lastError && !d.releaseAt ? (
              <p className="text-sm text-ink-1">
                {d.state === 'pending' ? (
                  <span className="font-medium text-ink-0">
                    {t('adminSecurity.domainsNotYet')}:{' '}
                  </span>
                ) : null}
                {d.lastError}
              </p>
            ) : null}
            <div className="flex gap-2">
              {d.state !== 'failed' ? (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void check(d.id)}
                  className="rounded-md bg-accent px-3 py-1.5 text-sm text-accent-foreground disabled:opacity-50"
                >
                  {busy === d.id
                    ? t('adminSecurity.domainsChecking')
                    : t('adminSecurity.domainsCheck')}
                </button>
              ) : null}
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void remove(d.id, d.hostname)}
                className="rounded-md border border-border px-3 py-1.5 text-sm text-ink-0 disabled:opacity-50"
              >
                {t('adminSecurity.domainsRemove')}
              </button>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <input
          value={hostname}
          onChange={(e) => setHostname(e.target.value)}
          placeholder={t('adminSecurity.domainsPlaceholder')}
          spellCheck={false}
          className="min-w-0 flex-1 rounded-md border border-border bg-surface-0 px-3 py-2 font-mono text-sm text-ink-0"
        />
        <button
          type="button"
          disabled={busy !== null || hostname.trim() === ''}
          onClick={() => void add()}
          className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-50"
        >
          {busy === 'add' ? t('adminSecurity.domainsAdding') : t('adminSecurity.domainsAdd')}
        </button>
      </div>
      {note ? <p className="text-sm text-ink-1">{note}</p> : null}
    </section>
  );
}

function RecordRows({
  type,
  name,
  value,
  mono,
}: {
  type: string;
  name: string;
  value: string;
  mono: string;
}) {
  const t = useT();
  const row = 'grid grid-cols-[4rem_1fr_auto] items-center gap-2';
  return (
    <div className="space-y-1">
      <div className={row}>
        <span>{t('adminSecurity.domainsType')}</span>
        <code className={mono}>{type}</code>
        <span />
      </div>
      <div className={row}>
        <span>{t('adminSecurity.domainsName')}</span>
        <code className={mono}>{name}</code>
        <CopyButton value={name} />
      </div>
      <div className={row}>
        <span>{t('adminSecurity.domainsValue')}</span>
        <code className={mono}>{value}</code>
        <CopyButton value={value} />
      </div>
    </div>
  );
}

/** Shown in place of the form when the addresses could not be loaded, so the section does not simply vanish. */
export function CustomDomainsLoadError() {
  const t = useT();
  const router = useRouter();
  return (
    <section id="custom-domains" className="space-y-3 rounded-md border border-border bg-surface-1 p-4">
      <h2 className="text-sm font-semibold text-ink-0">{t('adminSecurity.domainsTitle')}</h2>
      <p role="alert" className="text-sm text-ink-1">{t('adminAddresses.domainsLoadFailed')}</p>
      <button
        type="button"
        onClick={() => router.refresh()}
        className="inline-flex h-9 items-center rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
      >
        {t('adminSecurity.embedRetry')}
      </button>
    </section>
  );
}
