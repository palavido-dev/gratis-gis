// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { FileText, Loader2, Search } from 'lucide-react';
import type { Item } from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';
import { peekCachedUserName } from '@/lib/user-name-cache';
import { checkAnswersEditable, loadAllForms } from './data-collection-form-check';

/** A form chosen to start a collection from, and where its answers are kept. */
export interface ChosenCollectionForm {
  formId: string;
  title: string;
  /** The form's own Submissions layer. */
  dataLayerId: string;
  layerKey: string;
}

/** The refusal, naming the owner of the answers table when that can be read. */
function NoEditMessage({ ownerId }: { ownerId: string | null }) {
  const t = useT();
  const [, tick] = useState(0);
  const name = ownerId ? peekCachedUserName(ownerId) : null;
  useEffect(() => {
    if (!ownerId || name) return;
    const timer = setInterval(() => tick((n) => n + 1), 400);
    const stop = setTimeout(() => clearInterval(timer), 4000);
    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [ownerId, name]);
  return <>{name ? t('dataCollectionForm.noEditAnswersNamed', { owner: name }) : t('dataCollectionForm.noEditAnswers')}</>;
}

/**
 * The form-first start of a collection: find the form by name. The
 * collection then collects into that form's own Submissions table, and
 * the form is bound to it, so collectors get the custom form and not
 * one generated from the table's fields.
 */
export function DataCollectionFormPicker({
  value,
  onChange,
  onUseLayers,
}: {
  value: ChosenCollectionForm | null;
  onChange: (next: ChosenCollectionForm | null) => void;
  /** "No custom form": switch to picking layers and tables instead. */
  onUseLayers: () => void;
}) {
  const t = useT();
  const [forms, setForms] = useState<Array<Pick<Item, 'id' | 'title'>> | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [q, setQ] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pickError, setPickError] = useState<React.ReactNode>(null);
  const [changing, setChanging] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const list = await loadAllForms(fetch, controller.signal);
        setForms(list.sort((x, y) => x.title.localeCompare(y.title)));
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
        setLoadError(true);
        setForms([]);
      }
    })();
    return () => controller.abort();
  }, []);

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (forms ?? []).filter((f) => !term || f.title.toLowerCase().includes(term));
  }, [forms, q]);

  async function choose(form: Pick<Item, 'id' | 'title'>) {
    setBusyId(form.id);
    setPickError(null);
    try {
      const res = await fetch(`/api/portal/items/${form.id}`);
      if (!res.ok) throw new Error(String(res.status));
      const full = (await res.json()) as Item;
      const data = full.data as { linkedLayerId?: string; linkedLayerKey?: string } | null;
      if (!data?.linkedLayerId) {
        setPickError(t('dataCollectionForm.noAnswersTable'));
        return;
      }
      // The collection can lend only what its owner may edit, and that is
      // the person making it. A form they can open but whose answers they
      // cannot edit would make a collection that refuses every record.
      const access = await checkAnswersEditable(fetch, data.linkedLayerId);
      if (access.status !== 'ok') {
        onChange(null);
        setPickError(
          access.status === 'error' ? (
            t('dataCollectionForm.checkFailed')
          ) : (
            <NoEditMessage ownerId={access.ownerId} />
          ),
        );
        return;
      }
      onChange({
        formId: form.id,
        title: form.title,
        dataLayerId: data.linkedLayerId,
        layerKey: data.linkedLayerKey ?? 'submissions',
      });
      setChanging(false);
    } catch {
      onChange(null);
      setPickError(t('dataCollectionForm.loadFormFailed'));
    } finally {
      setBusyId(null);
    }
  }

  const showList = !value || changing;
  return (
    <section className="space-y-3 rounded-md border border-border bg-surface-1 p-4">
      <header className="flex items-center gap-2">
        <FileText className="h-4 w-4 text-accent" />
        <h2 className="text-sm font-semibold">{t('dataCollectionForm.title')}</h2>
      </header>

      {value && !changing ? (
        <div className="space-y-2 text-sm">
          <p className="font-medium text-ink-0">{value.title}</p>
          <p className="text-xs text-muted">
            {t('dataCollectionForm.answersGoTo', { form: value.title })}
          </p>
          <div className="flex items-center gap-3 text-xs">
            <Link
              href={`/items/${value.formId}`}
              target="_blank"
              rel="noreferrer"
              className="text-accent hover:underline"
            >
              {t('dataCollectionForm.preview')}
            </Link>
            <button
              type="button"
              onClick={() => setChanging(true)}
              className="text-accent hover:underline"
            >
              {t('dataCollectionForm.change')}
            </button>
          </div>
        </div>
      ) : null}

      {showList ? (
        <>
          <label className="flex items-center gap-2 rounded-md border border-border bg-surface-0 px-2 focus-within:border-accent">
            <Search className="h-4 w-4 text-muted" />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('dataCollectionForm.searchPlaceholder')}
              className="h-9 flex-1 bg-transparent text-sm text-ink-0 outline-hidden placeholder:text-muted"
            />
          </label>
          {loadError ? (
            <p role="alert" className="text-xs text-danger">
              {t('dataCollectionForm.loadFailed')}
            </p>
          ) : null}
          {pickError ? (
            <p role="alert" className="text-xs text-danger">
              {pickError}
            </p>
          ) : null}
          {forms === null ? (
            <div className="flex items-center gap-2 text-xs text-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t('dataCollectionForm.loading')}
            </div>
          ) : filtered.length === 0 ? (
            <p className="rounded-md border border-dashed border-border bg-surface-0 px-3 py-4 text-center text-xs text-muted">
              {t('dataCollectionForm.none')}
            </p>
          ) : (
            <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border bg-surface-0">
              {filtered.map((f) => (
                <li key={f.id}>
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void choose(f)}
                    className={`flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-surface-2 disabled:opacity-60 ${
                      value?.formId === f.id ? 'bg-accent/10' : ''
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium text-ink-0">{f.title}</span>
                    {busyId === f.id ? <Loader2 className="h-3.5 w-3.5 animate-spin text-muted" /> : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {changing ? (
            <button
              type="button"
              onClick={() => setChanging(false)}
              className="text-xs text-muted hover:text-ink-1"
            >
              {t('dataCollectionForm.keep')}
            </button>
          ) : null}
        </>
      ) : null}

      <p className="border-t border-border pt-2 text-xs text-muted">
        {t('dataCollectionForm.noCustomForm')}{' '}
        <button type="button" onClick={onUseLayers} className="text-accent hover:underline">
          {t('dataCollectionForm.useLayers')}
        </button>
      </p>
    </section>
  );
}
