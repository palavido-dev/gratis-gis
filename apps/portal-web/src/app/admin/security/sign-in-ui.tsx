// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { cloneElement, isValidElement, useEffect, useId, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { isPlainHttp, redirectAddress } from './sign-in-address';

/** Shared field style for this page. */
export const FIELD =
  'mt-1 w-full rounded-md border border-border bg-surface-0 px-3 py-2 text-sm text-ink-0 read-only:bg-surface-1 disabled:opacity-60';

export const PRIMARY = 'rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-foreground disabled:opacity-50';
export const SECONDARY = 'rounded-md border border-border px-4 py-2 text-sm text-ink-0 disabled:opacity-50';
export const DANGER = 'rounded-md border border-red-300 px-4 py-2 text-sm text-red-700 dark:border-red-800 dark:text-red-300 disabled:opacity-50';

export type Tone = 'ok' | 'warn' | 'bad' | 'plain';

/** A short status word with a colour that also reads in print (the word carries the meaning). */
export function Badge({ tone = 'plain', children }: { tone?: Tone; children: ReactNode }) {
  const cls =
    tone === 'ok'
      ? 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-200'
      : tone === 'warn'
        ? 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200'
        : tone === 'bad'
          ? 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200'
          : 'border border-border bg-surface-0 text-ink-0';
  return <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>{children}</span>;
}

/**
 * A boxed message. A `bad` notice is announced at once (an error after an
 * action); the rest are polite status text, so a note that is simply on the
 * page is not read out again and again.
 */
export function Notice({ tone = 'plain', children }: { tone?: Tone; children: ReactNode }) {
  const cls =
    tone === 'ok'
      ? 'border-green-300 bg-green-50 dark:border-green-800 dark:bg-green-950'
      : tone === 'warn'
        ? 'border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950'
        : tone === 'bad'
          ? 'border-red-300 bg-red-50 dark:border-red-800 dark:bg-red-950'
          : 'border-border bg-surface-1';
  return (
    <div role={tone === 'bad' ? 'alert' : 'status'} className={`mt-3 rounded-md border px-3 py-2 text-sm text-ink-0 ${cls}`}>
      {children}
    </div>
  );
}

/** Move keyboard focus to an element when it appears, so a screen reader starts at the new content. */
export function useFocusOnMount<T extends HTMLElement>(): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return ref;
}

/** A saved setting as plain text: a small label and its value. */
export function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="mt-3">
      <dt className="text-xs text-ink-1">{label}</dt>
      <dd className={`mt-0.5 break-words text-sm text-ink-0 ${mono ? 'font-mono text-xs' : ''}`}>{value}</dd>
    </div>
  );
}

/** One numbered step of the page. */
export function StepCard({
  id,
  title,
  badge,
  children,
}: {
  id: string;
  title: string;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-4 rounded-lg border border-border bg-surface-0 p-4 shadow-card">
      <header className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-ink-0">{title}</h2>
        {badge}
      </header>
      {children}
    </section>
  );
}

/** A read-only value with a Copy button. */
export function CopyField({ value, label }: { value: string; label?: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  function copy() {
    const ok = () => {
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    };
    // The clipboard is missing on plain http pages: select the text so Ctrl+C works.
    if (!navigator.clipboard) {
      input.current?.select();
      return;
    }
    void navigator.clipboard.writeText(value).then(ok, () => input.current?.select());
  }
  return (
    <div>
      {label ? <span className="block text-sm font-medium text-ink-0">{label}</span> : null}
      <div className="mt-1 flex gap-2">
        <input ref={input} readOnly value={value} aria-label={label} className={`${FIELD} mt-0 font-mono text-xs`} onFocus={(e) => e.currentTarget.select()} />
        <button type="button" className={SECONDARY} onClick={copy}>
          {done ? t('adminSignIn.copied') : t('adminSignIn.copy')}
        </button>
        <span role="status" className="sr-only">
          {done ? t('adminSignIn.copied') : ''}
        </span>
      </div>
    </div>
  );
}

/**
 * A labelled input with an optional hint underneath. The hint is tied to the
 * field with aria-describedby, so it is read as a description and does not
 * become part of the field's name.
 */
export function Labeled({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string | undefined;
  children: ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  if (!isValidElement(children)) {
    return (
      <label className="mt-4 block text-sm font-medium text-ink-0">
        {label}
        {hint ? <span className="mt-0.5 block text-xs font-normal text-ink-1">{hint}</span> : null}
        {children}
      </label>
    );
  }
  return (
    <div className="mt-4">
      <label htmlFor={id} className="block text-sm font-medium text-ink-0">
        {label}
      </label>
      {hint ? (
        <span id={hintId} className="mt-0.5 block text-xs font-normal text-ink-1">
          {hint}
        </span>
      ) : null}
      {cloneElement(children as ReactElement<Record<string, unknown>>, {
        id,
        ...(hint ? { 'aria-describedby': hintId } : {}),
      })}
    </div>
  );
}

/**
 * The redirect address to give the provider, with a copy button. When the portal could not work out its own
 * sign-in address it says so, in place of showing half of an address that cannot work.
 */
export function RedirectAddress({ issuer, alias, hint }: { issuer: string; alias: string; hint?: boolean }) {
  const t = useT();
  const address = redirectAddress(issuer, alias);
  if (address === null) return <Notice tone="bad">{t('adminSignIn.redirectMissing')}</Notice>;
  return (
    <div>
      <CopyField label={t('adminSignIn.redirectLabel')} value={address} />
      {isPlainHttp(address) ? <p className="mt-1 text-xs text-ink-1">{t('adminSignIn.redirectHttp')}</p> : null}
      {hint ? <p className="mt-1 text-xs text-ink-1">{t('adminSignIn.redirectKeep')}</p> : null}
    </div>
  );
}
