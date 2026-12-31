// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  type DataLayerDataV3,
  type LayerRule,
  type PickListColumn,
  type PickListEntry,
} from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';
import {
  buildFillRule,
  describeRule,
  pickListColumnChoices,
  pickListSource,
  tryRule,
  type WizardPickList,
} from '@/lib/rule-wizard';

interface PickListOption {
  id: string;
  title: string;
}

/**
 * Rules for each layer (admin only). The first wizard fills a field from
 * a pick list, such as a species picking its common name. The server
 * applies the rules whenever a record is saved. Other rule kinds that
 * already exist on a layer are listed so they can be turned off or removed.
 */
export function RulesEditor({
  data,
  onChange,
}: {
  data: DataLayerDataV3;
  onChange: (next: DataLayerDataV3) => void;
}) {
  const t = useT();
  const [layerIdx, setLayerIdx] = useState(0);
  const layer = data.layers[Math.min(layerIdx, data.layers.length - 1)];
  const [lists, setLists] = useState<PickListOption[]>([]);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    let off = false;
    void fetch('/api/portal/items?type=pick_list')
      .then((r) => (r.ok ? r.json() : null))
      .then((rows: Array<{ id: string; title: string }> | null) => {
        if (off || !Array.isArray(rows)) return;
        setLists(rows.map((x) => ({ id: x.id, title: x.title })));
      })
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, []);

  if (!layer) return null;
  const rules = layer.rules ?? [];

  function setRules(next: LayerRule[]) {
    onChange({
      ...data,
      layers: data.layers.map((l) => {
        if (l !== layer) return l;
        const copy = { ...l };
        delete copy.rules;
        return next.length ? { ...copy, rules: next } : copy;
      }),
    });
  }

  return (
    <section className="space-y-3 rounded-md border border-border p-3" aria-label={t('rulesEditor.title')}>
      <div>
        <h3 className="text-sm font-medium">{t('rulesEditor.title')}</h3>
        <p className="mt-0.5 text-xs text-muted">{t('rulesEditor.intro')}</p>
      </div>
      {data.layers.length > 1 ? (
        <select
          className="rounded-md border border-border bg-surface px-2 py-1 text-sm"
          value={layerIdx}
          onChange={(e) => {
            setLayerIdx(Number(e.target.value));
            setAdding(false);
          }}
          aria-label={t('rulesEditor.layer')}
        >
          {data.layers.map((l, i) => (
            <option key={l.id} value={i}>
              {l.label || l.name}
            </option>
          ))}
        </select>
      ) : null}

      {rules.length === 0 ? <p className="text-xs text-muted">{t('rulesEditor.none')}</p> : null}
      <ul className="space-y-1">
        {rules.map((r) => (
          <li key={r.id} className="flex items-center gap-2 rounded border border-border px-2 py-1 text-sm">
            <label className="flex flex-1 items-center gap-2">
              <input
                type="checkbox"
                checked={r.enabled !== false}
                onChange={(e) =>
                  setRules(rules.map((x) => (x.id === r.id ? { ...x, enabled: e.target.checked } : x)))
                }
              />
              <span className="flex-1">{describeRule(r)}</span>
            </label>
            {r.kind === 'calculate' && r.overwrite === 'always' ? (
              <span className="text-xs text-muted" title={t('rulesEditor.alwaysHint')}>
                {t('rulesEditor.alwaysShort')}
              </span>
            ) : null}
            <span className="text-xs text-muted">{t(`rulesEditor.kind.${r.kind}`)}</span>
            <button
              type="button"
              className="text-muted hover:text-danger"
              aria-label={t('rulesEditor.remove')}
              onClick={() => setRules(rules.filter((x) => x.id !== r.id))}
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </li>
        ))}
      </ul>

      {adding ? (
        <FillWizard
          fields={layer.fields}
          lists={lists}
          existing={rules}
          onCancel={() => setAdding(false)}
          onAdd={(rule) => {
            setRules([...rules, rule]);
            setAdding(false);
          }}
        />
      ) : (
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-sm hover:bg-surface-2"
          onClick={() => setAdding(true)}
        >
          <Plus className="h-4 w-4" />
          {t('rulesEditor.addFill')}
        </button>
      )}
      <p className="text-xs text-muted">{t('rulesEditor.whenApplied')}</p>
    </section>
  );
}

function FillWizard({
  fields,
  lists,
  existing,
  onAdd,
  onCancel,
}: {
  fields: DataLayerDataV3['layers'][number]['fields'];
  lists: PickListOption[];
  existing: LayerRule[];
  onAdd: (r: LayerRule) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const taken = new Set(existing.filter((r) => r.kind !== 'constraint' && r.field).map((r) => r.field));
  const fillable = fields.filter((f) => !taken.has(f.name));
  const [field, setField] = useState(fillable[0]?.name ?? '');
  const [matchField, setMatchField] = useState('');
  const [listId, setListId] = useState('');
  const [list, setList] = useState<WizardPickList | null>(null);
  const [keyColumn, setKeyColumn] = useState('code');
  const [resultColumn, setResultColumn] = useState('label');
  const [always, setAlways] = useState(false);
  const [sample, setSample] = useState('');

  useEffect(() => {
    if (!listId) {
      setList(null);
      return;
    }
    let off = false;
    void fetch(`/api/portal/items/${listId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { title?: string; data?: { entries?: PickListEntry[]; columns?: PickListColumn[] } } | null) => {
        if (off || !b) return;
        setList({
          title: b.title ?? lists.find((l) => l.id === listId)?.title ?? '',
          entries: b.data?.entries ?? [],
          columns: b.data?.columns ?? [],
        });
      })
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, [listId, lists]);

  const duplicate = !!list && lists.filter((l) => l.title === list.title).length > 1;
  const choices = list ? pickListColumnChoices(list) : [];
  const rule = useMemo(
    () =>
      list && field && matchField
        ? buildFillRule(
            { field, matchField, listTitle: list.title, keyColumn, resultColumn, always },
            `rule-${Date.now().toString(36)}`,
          )
        : null,
    [list, field, matchField, keyColumn, resultColumn, always],
  );
  const tried = useMemo(
    () =>
      rule && list && sample.trim()
        ? tryRule(rule, fields, pickListSource(list), { [matchField]: sample.trim() })
        : null,
    [rule, list, fields, matchField, sample],
  );
  const check = useMemo(
    () => (rule && list ? tryRule(rule, fields, pickListSource(list), {}) : null),
    [rule, list, fields],
  );
  const invalid = !!check && check.problems.length > 0;
  const fieldSelect = (value: string, set: (v: string) => void, label: string, opts = fields) => (
    <label className="block text-xs">
      <span className="text-muted">{label}</span>
      <select
        className="mt-0.5 block w-full rounded-md border border-border bg-surface px-2 py-1 text-sm"
        value={value}
        onChange={(e) => set(e.target.value)}
      >
        <option value="">{t('rulesEditor.choose')}</option>
        {opts.map((f) => (
          <option key={f.name} value={f.name}>
            {f.label || f.name}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="space-y-2 rounded-md border border-accent/30 bg-accent/5 p-3">
      <p className="text-sm font-medium">{t('rulesEditor.fillTitle')}</p>
      {fieldSelect(field, setField, t('rulesEditor.fieldToFill'), fillable)}
      <label className="block text-xs">
        <span className="text-muted">{t('rulesEditor.pickList')}</span>
        <select
          className="mt-0.5 block w-full rounded-md border border-border bg-surface px-2 py-1 text-sm"
          value={listId}
          onChange={(e) => setListId(e.target.value)}
        >
          <option value="">{t('rulesEditor.choose')}</option>
          {lists.map((l) => (
            <option key={l.id} value={l.id}>
              {l.title}
            </option>
          ))}
        </select>
      </label>
      {duplicate ? <p className="text-xs text-danger">{t('rulesEditor.duplicateTitle')}</p> : null}
      {list ? (
        <>
          {fieldSelect(matchField, setMatchField, t('rulesEditor.matchField'), fields.filter((f) => f.name !== field))}
          <label className="block text-xs">
            <span className="text-muted">{t('rulesEditor.matchColumn')}</span>
            <select
              className="mt-0.5 block w-full rounded-md border border-border bg-surface px-2 py-1 text-sm"
              value={keyColumn}
              onChange={(e) => setKeyColumn(e.target.value)}
            >
              {choices.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-xs">
            <span className="text-muted">{t('rulesEditor.resultColumn')}</span>
            <select
              className="mt-0.5 block w-full rounded-md border border-border bg-surface px-2 py-1 text-sm"
              value={resultColumn}
              onChange={(e) => setResultColumn(e.target.value)}
            >
              {choices.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} />
            {t('rulesEditor.always')}
          </label>
          <label className="block text-xs">
            <span className="text-muted">{t('rulesEditor.tryIt')}</span>
            <input
              className="mt-0.5 block w-full rounded-md border border-border bg-surface px-2 py-1 text-sm"
              value={sample}
              onChange={(e) => setSample(e.target.value)}
              placeholder={t('rulesEditor.tryPlaceholder')}
            />
          </label>
          {tried ? (
            <p className="text-xs" role="status">
              {!tried.ok
                ? tried.problems.join(' ')
                : tried.skipped || !(field in tried.filled)
                  ? t('rulesEditor.tryNoMatch')
                  : t('rulesEditor.tryResult', { field, value: String(tried.filled[field]) })}
            </p>
          ) : null}
          {invalid && check ? <p className="text-xs text-danger">{check.problems.join(' ')}</p> : null}
        </>
      ) : null}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={!rule || duplicate || invalid}
          className="rounded-md bg-accent px-3 py-1 text-sm text-accent-foreground disabled:opacity-50"
          onClick={() => rule && onAdd(rule)}
        >
          {t('rulesEditor.add')}
        </button>
        <button type="button" className="rounded-md border border-border px-3 py-1 text-sm" onClick={onCancel}>
          {t('rulesEditor.cancel')}
        </button>
      </div>
    </div>
  );
}
