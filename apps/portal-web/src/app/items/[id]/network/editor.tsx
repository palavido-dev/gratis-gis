// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { Loader2, Save } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import { LayerPicker, useDataLayerOptions } from './layer-picker';
import { CUSTOMER_LAYER, guessDiameterField, guessLabelField, guessLayer, guessSumFields, guessReversedField, guessRoughnessField, guessValveStatusField, PIPE_LAYER, STRUCTURE_LAYER, VALVE_LAYER } from './guess';
import { errorText } from './types';
import type { LayerRef, NetworkSettings } from './types';

interface Props {
  itemId: string;
  initial: Partial<NetworkSettings> | null;
  canEdit: boolean;
  onSaved: (data: NetworkSettings) => void;
}

/**
 * Set up a Network: say what kind it is and which layers hold the pipes, valves and structures.
 * Joins and dismissed warnings are kept as they are: this only changes the settings.
 */
export function NetworkSetup({ itemId, initial, canEdit, onSaved }: Props) {
  const t = useT();
  const { options, error: optionsError } = useDataLayerOptions();
  const [kind, setKind] = useState<'water' | 'gravity'>(initial?.kind ?? 'water');
  const [pipes, setPipes] = useState<LayerRef | undefined>(initial?.pipes);
  const [valves, setValves] = useState<LayerRef | undefined>(initial?.valves);
  const [structures, setStructures] = useState<LayerRef | undefined>(initial?.structures);
  const [customers, setCustomers] = useState<LayerRef | undefined>(initial?.customers);
  const [customerLabelField, setCustomerLabelField] = useState(initial?.customerLabelField ?? '');
  const [customerSumFields, setCustomerSumFields] = useState<string[]>(initial?.customerSumFields ?? []);
  const [customerFields, setCustomerFields] = useState<string[]>([]);
  const [customerNumeric, setCustomerNumeric] = useState<string[]>([]);
  const [pipeLabelField, setPipeLabelField] = useState(initial?.pipeLabelField ?? '');
  const [valveLabelField, setValveLabelField] = useState(initial?.valveLabelField ?? '');
  // A new network is pre-filled from what the layers and fields are called; one already set up is left as it is.
  const [diameterField, setDiameterField] = useState(initial?.diameterField ?? '');
  const [diameterUnit, setDiameterUnit] = useState<'' | 'mm' | 'in'>(initial?.diameterUnit ?? '');
  const [roughnessField, setRoughnessField] = useState(initial?.roughnessField ?? '');
  const fresh = !initial?.pipes;
  const [valveClosedField, setValveClosedField] = useState(initial?.valveClosedField ?? '');
  const [reversedField, setReversedField] = useState(initial?.reversedField ?? '');
  const [pipeFields, setPipeFields] = useState<string[]>([]);
  const [valveFields, setValveFields] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!fresh || options.length === 0) return;
    setPipes((cur) => {
      if (cur) return cur;
      const hit = options.find((o) => PIPE_LAYER.test(o.title) && !VALVE_LAYER.test(o.title) && !STRUCTURE_LAYER.test(o.title));
      return hit ? { itemId: hit.id, layerKey: '' } : cur;
    });
    setValves((cur) => {
      const id = guessLayer(options, VALVE_LAYER);
      return cur ?? (id ? { itemId: id, layerKey: '' } : cur);
    });
    setStructures((cur) => {
      const id = guessLayer(options, STRUCTURE_LAYER);
      return cur ?? (id ? { itemId: id, layerKey: '' } : cur);
    });
    setCustomers((cur) => {
      const id = guessLayer(options, CUSTOMER_LAYER);
      return cur ?? (id ? { itemId: id, layerKey: '' } : cur);
    });
  }, [fresh, options]);

  useEffect(() => {
    if (!fresh || pipeFields.length === 0) return;
    setPipeLabelField((cur) => cur || guessLabelField(pipeFields, 'pipe') || '');
    setReversedField((cur) => cur || guessReversedField(pipeFields) || '');
    setDiameterField((cur) => cur || guessDiameterField(pipeFields) || '');
    setRoughnessField((cur) => cur || guessRoughnessField(pipeFields) || '');
  }, [fresh, pipeFields]);

  useEffect(() => {
    // Runs for an existing network too: adding a customers layer later fills in the same guesses.
    if (!customers || customerFields.length === 0) return;
    setCustomerLabelField((cur) => cur || guessLabelField(customerFields, 'pipe') || '');
    setCustomerSumFields((cur) => (cur.length ? cur : guessSumFields(customerNumeric)));
  }, [customers, customerFields, customerNumeric]);

  useEffect(() => {
    if (!fresh || valveFields.length === 0) return;
    setValveLabelField((cur) => cur || guessLabelField(valveFields, 'valve') || '');
    setValveClosedField((cur) => cur || guessValveStatusField(valveFields) || '');
  }, [fresh, valveFields]);

  const ready = Boolean(pipes?.itemId && pipes.layerKey) && (!valves || valves.layerKey !== '') && (!structures || structures.layerKey !== '') && (!customers || customers.layerKey !== '');

  async function save() {
    if (!pipes || !ready) return;
    setSaving(true);
    setError(null);
    try {
      // Read the item again so joins made since this page loaded are kept.
      const cur = await fetch(`/api/portal/items/${itemId}`);
      if (!cur.ok) throw new Error(await errorText(cur, t('network.setup.saveError')));
      const item = (await cur.json()) as { data?: Partial<NetworkSettings> | null; updatedAt: string };
      const data: NetworkSettings = {
        version: 1,
        kind,
        pipes,
        ...(valves ? { valves } : {}),
        ...(structures ? { structures } : {}),
        ...(customers ? { customers } : {}),
        ...(customers && customerLabelField ? { customerLabelField } : {}),
        ...(customers && customerSumFields.length ? { customerSumFields } : {}),
        ...(initial?.tolerance !== undefined ? { tolerance: initial.tolerance } : {}),
        ...(pipeLabelField ? { pipeLabelField } : {}),
        ...(valveLabelField ? { valveLabelField } : {}),
        ...(kind === 'water' && diameterField ? { diameterField, ...(diameterUnit ? { diameterUnit } : {}) } : {}),
        ...(kind === 'water' && roughnessField ? { roughnessField } : {}),
        ...(valveClosedField ? { valveClosedField } : {}),
        ...(reversedField ? { reversedField } : {}),
        links: item.data?.links ?? [],
        dismissed: item.data?.dismissed ?? [],
      };
      const res = await fetch(`/api/portal/items/${itemId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data, expectedUpdatedAt: item.updatedAt }),
      });
      if (!res.ok) throw new Error(await errorText(res, t('network.setup.saveError')));
      onSaved(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('network.setup.saveError'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-4 rounded-md border border-border bg-surface p-4">
      <div>
        <h2 className="text-base font-semibold text-ink-1">{t('network.setup.title')}</h2>
        <p className="text-sm text-muted">{t('network.setup.intro')}</p>
      </div>
      {optionsError ? <p className="text-sm text-danger">{t('network.setup.loadError')}</p> : null}

      <fieldset className="space-y-1" disabled={!canEdit}>
        <legend className="text-sm font-medium text-ink-1">{t('network.setup.kind')}</legend>
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" name="net-kind" checked={kind === 'water'} onChange={() => setKind('water')} />
          {t('network.setup.kindWater')}
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" name="net-kind" checked={kind === 'gravity'} onChange={() => setKind('gravity')} />
          {t('network.setup.kindGravity')}
        </label>
      </fieldset>

      <LayerPicker label={t('network.setup.pipes')} value={pipes} onChange={setPipes} options={options} geometry="line" disabled={!canEdit} onFields={setPipeFields} />
      <LayerPicker label={t('network.setup.valves')} value={valves} onChange={setValves} options={options} geometry="point" optional disabled={!canEdit} onFields={setValveFields} />
      {kind === 'gravity' ? (
        <LayerPicker label={t('network.setup.structures')} value={structures} onChange={setStructures} options={options} geometry="point" optional disabled={!canEdit} />
      ) : null}

      <LayerPicker label={t('network.setup.customers')} value={customers} onChange={setCustomers} options={options} geometry="point" optional disabled={!canEdit} onFields={(f, n) => { setCustomerFields(f); setCustomerNumeric(n); }} />
      {customers ? (
        <div className="space-y-3 text-sm">
          <FieldSelect label={t('network.setup.customerLabelField')} hint={t('network.setup.labelHint')} value={customerLabelField} fields={customerFields} onChange={setCustomerLabelField} disabled={!canEdit} none={t('network.setup.none')} />
          {customerNumeric.length > 0 ? (
            <fieldset className="space-y-1" disabled={!canEdit}>
              <legend className="font-medium text-ink-1">{t('network.setup.customerSumFields')}</legend>
              {customerNumeric.map((f) => (
                <label key={f} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={customerSumFields.includes(f)}
                    onChange={(ev) => setCustomerSumFields((cur) => (ev.target.checked ? [...cur, f].slice(0, 10) : cur.filter((x) => x !== f)))}
                  />
                  {f}
                </label>
              ))}
              <span className="block text-xs text-muted">{t('network.setup.customerSumHint')}</span>
            </fieldset>
          ) : null}
        </div>
      ) : null}

      <details className="text-sm">
        <summary className="cursor-pointer font-medium text-ink-1">{t('network.setup.advanced')}</summary>
        <div className="mt-3 space-y-3">
          <FieldSelect label={t('network.setup.pipeLabelField')} hint={t('network.setup.labelHint')} value={pipeLabelField} fields={pipeFields} onChange={setPipeLabelField} disabled={!canEdit} none={t('network.setup.none')} />
          {valves ? (
            <FieldSelect label={t('network.setup.valveLabelField')} hint={t('network.setup.labelHint')} value={valveLabelField} fields={valveFields} onChange={setValveLabelField} disabled={!canEdit} none={t('network.setup.none')} />
          ) : null}
          {valves ? (
            <FieldSelect label={t('network.setup.valveClosedField')} hint={t('network.setup.valveClosedHint')} value={valveClosedField} fields={valveFields} onChange={setValveClosedField} disabled={!canEdit} none={t('network.setup.none')} />
          ) : null}
          {kind === 'water' ? (
            <>
              <FieldSelect label={t('network.setup.diameterField')} hint={t('network.setup.diameterHint')} value={diameterField} fields={pipeFields} onChange={setDiameterField} disabled={!canEdit} none={t('network.setup.none')} />
              {diameterField ? (
                <label className="block space-y-1">
                  <span className="font-medium text-ink-1">{t('network.setup.diameterUnit')}</span>
                  <select
                    className="w-full rounded-md border border-border bg-surface px-2 py-1.5"
                    value={diameterUnit}
                    disabled={!canEdit}
                    onChange={(e) => setDiameterUnit(e.target.value === 'in' ? 'in' : e.target.value === 'mm' ? 'mm' : '')}
                  >
                    <option value="">{t('network.setup.unitAuto')}</option>
                    <option value="mm">{t('network.setup.unitMm')}</option>
                    <option value="in">{t('network.setup.unitIn')}</option>
                  </select>
                </label>
              ) : null}
              <FieldSelect label={t('network.setup.roughnessField')} hint={t('network.setup.roughnessHint')} value={roughnessField} fields={pipeFields} onChange={setRoughnessField} disabled={!canEdit} none={t('network.setup.none')} />
            </>
          ) : null}
          {kind === 'gravity' ? (
            <FieldSelect label={t('network.setup.reversedField')} hint={t('network.setup.reversedHint')} value={reversedField} fields={pipeFields} onChange={setReversedField} disabled={!canEdit} none={t('network.setup.none')} />
          ) : null}
        </div>
      </details>

      {error ? <p className="text-sm text-danger">{error}</p> : null}
      {canEdit ? (
        <button
          type="button"
          onClick={() => void save()}
          disabled={!ready || saving}
          className="inline-flex items-center gap-2 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          {t('network.setup.save')}
        </button>
      ) : null}
    </section>
  );
}

function FieldSelect(props: {
  label: string;
  hint: string;
  value: string;
  fields: string[];
  onChange: (v: string) => void;
  disabled: boolean;
  none: string;
}) {
  return (
    <label className="block space-y-1">
      <span className="font-medium text-ink-1">{props.label}</span>
      <select
        className="w-full rounded-md border border-border bg-surface px-2 py-1.5"
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value)}
      >
        <option value="">{props.none}</option>
        {props.fields.map((f) => (
          <option key={f} value={f}>
            {f}
          </option>
        ))}
      </select>
      <span className="block text-xs text-muted">{props.hint}</span>
    </label>
  );
}
