// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useT } from '@/lib/i18n/locale-context';

export interface PlanNote {
  source: 'model' | 'server';
  text: string;
}

interface WireField {
  name: string;
  label: string;
  type: string;
}

interface WireLayer {
  ref: string;
  title: string;
  geometry: string;
  fields: WireField[];
  reuseItemId: string | null;
}

interface WireWidget {
  kind: string;
  layerRef?: string;
}

/**
 * The plan as the server sent it. Only what a person edits is typed;
 * everything else rides along untouched and goes back as it came, so
 * the server reads exactly what it wrote plus the edits.
 */
export interface WirePlan {
  summary: string;
  layers: WireLayer[];
  map: { title: string; [key: string]: unknown } | null;
  form: { title: string; [key: string]: unknown } | null;
  app: { title: string; widgets: WireWidget[]; [key: string]: unknown } | null;
  [key: string]: unknown;
}

const inputClass =
  'w-full rounded-md border border-border bg-surface-0 px-2 py-1 text-sm text-ink-0';
const removeClass =
  'shrink-0 rounded-md border border-border px-2 py-1 text-xs text-ink-1 hover:bg-surface-2';

/**
 * What the build is about to create, before it creates anything.
 * Titles, the summary and the field labels can be edited, and a
 * part, a field or a widget can be taken out. Nothing here makes an
 * item; Approve sends the plan back to be read again and built.
 */
export function BuildPlanEditor({
  plan,
  notes,
  busy,
  onChange,
  onApprove,
  onDiscard,
}: {
  plan: WirePlan;
  notes: PlanNote[];
  busy: boolean;
  onChange: (next: WirePlan) => void;
  onApprove: () => void;
  onDiscard: () => void;
}) {
  const t = useT();

  function setLayer(index: number, patch: Partial<WireLayer>) {
    onChange({
      ...plan,
      layers: plan.layers.map((layer, i) => (i === index ? { ...layer, ...patch } : layer)),
    });
  }

  const modelNotes = notes.filter((note) => note.source === 'model');
  const serverNotes = notes.filter((note) => note.source === 'server');

  return (
    <section
      aria-label={t('buildPage.planTitle')}
      className="space-y-4 rounded-md border border-border bg-surface-1 p-4"
    >
      <div>
        <h2 className="text-sm font-semibold text-ink-0">{t('buildPage.planTitle')}</h2>
        <p className="mt-1 text-sm text-muted">{t('buildPage.planHint')}</p>
      </div>

      <label className="block text-sm text-ink-0">
        {t('buildPage.summaryLabel')}
        <textarea
          className={`${inputClass} mt-1`}
          rows={2}
          maxLength={400}
          value={plan.summary}
          onChange={(event) => onChange({ ...plan, summary: event.target.value })}
        />
      </label>

      {plan.layers.map((layer, index) => (
        <fieldset key={layer.ref} className="space-y-2 rounded-md border border-border p-3">
          <legend className="px-1 text-xs text-muted">
            {layer.reuseItemId ? t('buildPage.existingLayer') : t('buildPage.newLayer')}
          </legend>
          <input
            className={inputClass}
            aria-label={t('buildPage.itemTitle')}
            maxLength={120}
            value={layer.title}
            disabled={layer.reuseItemId !== null}
            onChange={(event) => setLayer(index, { title: event.target.value })}
          />
          {layer.fields.length > 0 ? (
            <ul className="space-y-1">
              {layer.fields.map((field, fieldIndex) => (
                <li key={field.name} className="flex items-center gap-2">
                  <input
                    className={inputClass}
                    aria-label={t('buildPage.fieldLabel', { name: field.name })}
                    maxLength={80}
                    value={field.label}
                    onChange={(event) =>
                      setLayer(index, {
                        fields: layer.fields.map((f, i) =>
                          i === fieldIndex ? { ...f, label: event.target.value } : f,
                        ),
                      })
                    }
                  />
                  <span className="shrink-0 text-xs text-muted">{field.type}</span>
                  <button
                    type="button"
                    className={removeClass}
                    onClick={() =>
                      setLayer(index, { fields: layer.fields.filter((_, i) => i !== fieldIndex) })
                    }
                  >
                    {t('buildPage.remove')}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </fieldset>
      ))}

      {plan.map ? (
        <PartRow
          label={t('buildPage.mapHeading')}
          title={plan.map.title}
          onTitle={(title) => onChange({ ...plan, map: { ...plan.map!, title } })}
          // An app reads the map, so taking the map out takes the app out too.
          onRemove={() => onChange({ ...plan, map: null, app: null })}
        />
      ) : null}
      {plan.form ? (
        <PartRow
          label={t('buildPage.formHeading')}
          title={plan.form.title}
          onTitle={(title) => onChange({ ...plan, form: { ...plan.form!, title } })}
          onRemove={() => onChange({ ...plan, form: null })}
        />
      ) : null}
      {plan.app ? (
        <div className="space-y-2">
          <PartRow
            label={t('buildPage.appHeading')}
            title={plan.app.title}
            onTitle={(title) => onChange({ ...plan, app: { ...plan.app!, title } })}
            onRemove={() => onChange({ ...plan, app: null })}
          />
          {plan.app.widgets.length > 0 ? (
            <ul className="flex flex-wrap gap-2" aria-label={t('buildPage.widgetsHeading')}>
              {plan.app.widgets.map((widget, widgetIndex) => (
                <li
                  key={widget.kind}
                  className="flex items-center gap-1 rounded-full border border-border px-2 py-1 text-xs text-ink-0"
                >
                  {widget.kind}
                  <button
                    type="button"
                    aria-label={t('buildPage.removeWidget', { name: widget.kind })}
                    className="px-1 text-ink-1 hover:text-ink-0"
                    onClick={() =>
                      onChange({
                        ...plan,
                        app: {
                          ...plan.app!,
                          widgets: plan.app!.widgets.filter((_, i) => i !== widgetIndex),
                        },
                      })
                    }
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <Notes heading={t('buildPage.notesModel')} lines={modelNotes} />
      <Notes heading={t('buildPage.notesServer')} lines={serverNotes} />

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onApprove}
          disabled={busy || (plan.layers.length === 0 && !plan.form)}
          className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-50"
        >
          {busy ? t('buildPage.approving') : t('buildPage.approve')}
        </button>
        <button
          type="button"
          onClick={onDiscard}
          disabled={busy}
          className="rounded-md border border-border px-3 py-2 text-sm text-ink-0 hover:bg-surface-2 disabled:opacity-50"
        >
          {t('buildPage.startOver')}
        </button>
      </div>
    </section>
  );
}

function PartRow({
  label,
  title,
  onTitle,
  onRemove,
}: {
  label: string;
  title: string;
  onTitle: (title: string) => void;
  onRemove: () => void;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-2">
      <span className="w-14 shrink-0 text-xs text-muted">{label}</span>
      <input
        className={inputClass}
        aria-label={`${label}: ${t('buildPage.itemTitle')}`}
        maxLength={120}
        value={title}
        onChange={(event) => onTitle(event.target.value)}
      />
      <button type="button" className={removeClass} onClick={onRemove}>
        {t('buildPage.remove')}
      </button>
    </div>
  );
}

function Notes({ heading, lines }: { heading: string; lines: PlanNote[] }) {
  if (lines.length === 0) return null;
  return (
    <div role="note">
      <p className="text-sm font-medium text-ink-0">{heading}</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-ink-0">
        {lines.map((line, index) => (
          <li key={`${index}-${line.text}`}>{line.text}</li>
        ))}
      </ul>
    </div>
  );
}
