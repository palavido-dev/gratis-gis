// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Printer } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import type { VoiceCard, VoiceCardField } from '@/lib/voice-card';

/**
 * The card is plain black on white, large and bold, so it reads on a clipboard in sun. Its words are English
 * on purpose: voice works in English only, so these are the words the phones listen for. Only the page around
 * the card is translated.
 */
export function VoiceCardView({
  itemId,
  collectionTitle,
  cards,
}: {
  itemId: string;
  collectionTitle: string;
  cards: VoiceCard[];
}) {
  const t = useT();
  const [off, setOff] = useState<Set<number>>(new Set());
  const printing = cards.filter((_, i) => !off.has(i));

  function print() {
    // The same print path as the map runtime: a class on <body> that hides the app's own chrome while the
    // browser's print dialog is open (see globals.css), and the page's own button to open it.
    document.body.classList.add('print-voice-card');
    try {
      window.print();
    } finally {
      document.body.classList.remove('print-voice-card');
    }
  }

  return (
    <div className="mx-auto max-w-3xl p-4 print:p-0">
      <div data-print-hide className="mb-4 space-y-3">
        <Link href={`/items/${itemId}`} className="inline-flex items-center gap-1 text-sm text-accent hover:underline">
          <ArrowLeft className="h-3.5 w-3.5" />
          {t('collectorAccess.voiceCardBack')}
        </Link>
        <h1 className="text-xl font-semibold text-ink-0">
          {t('collectorAccess.voiceCardTitle')}: {collectionTitle}
        </h1>
        {cards.length === 0 ? (
          <p role="status" className="rounded-md border border-border bg-surface-1 p-3 text-sm">
            {t('collectorAccess.voiceCardNoPoint')}
          </p>
        ) : (
          <>
            <p className="text-sm text-muted">{t('collectorAccess.voiceCardIntro')}</p>
            {cards.length > 1 ? (
              <ul className="space-y-1 text-sm">
                {cards.map((c, i) => (
                  <li key={i}>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={!off.has(i)}
                        onChange={(e) =>
                          setOff((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.delete(i);
                            else next.add(i);
                            return next;
                          })
                        }
                      />
                      {t('collectorAccess.voiceCardInclude', { layer: c.title })}
                    </label>
                  </li>
                ))}
              </ul>
            ) : null}
            <button
              type="button"
              onClick={print}
              disabled={printing.length === 0}
              className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
            >
              <Printer className="h-4 w-4" />
              {t('collectorAccess.voiceCardPrint')}
            </button>
          </>
        )}
      </div>

      <div className="voice-card-sheet">
        {cards.map((card, i) => (
          <CardPage
            key={i}
            card={card}
            heading={cards.length > 1 ? `${collectionTitle}: ${card.title}` : collectionTitle}
            hidden={off.has(i)}
          />
        ))}
      </div>
    </div>
  );
}

function CardPage({ card, heading, hidden }: { card: VoiceCard; heading: string; hidden: boolean }) {
  const unsayable = card.fields.flatMap((f) => (f.unsayable.length ? [`${f.label}: ${f.unsayable.join(', ')}`] : []));
  const starred = card.fields.some((f) => f.numberChoices.length > 0);
  // A table, so a card that runs onto a second sheet repeats its title above and its commands below on every
  // sheet: the browser repeats a table's head and foot (Safari repeats only the head).
  return (
    <section
      aria-label={heading}
      className={`voice-card mb-6 border-2 border-black bg-white p-4 text-black ${hidden ? 'opacity-40 print:hidden' : ''}`}
    >
      <table className="w-full border-collapse">
        <thead className="table-header-group">
          <tr>
            <td className="pb-2">
              <h2 className="mb-1 text-[15px] font-bold uppercase tracking-wide">{heading}</h2>
              <p className="border-b-2 border-black pb-2 text-[15px]">Say the field name, then the answer.</p>
            </td>
          </tr>
        </thead>
        <tfoot className="table-footer-group">
          <tr>
            <td className="pt-3">
              <div className="break-inside-avoid border-2 border-black p-3 text-[19px] font-bold leading-snug">
                <p>UNDO &nbsp; READ BACK</p>
                <p>DONE (or SAVE / SUBMIT)</p>
                <p>PAUSE &nbsp; RESUME</p>
                <p className="mt-1 text-[14px] font-normal">
                  &ldquo;point&rdquo; alone also starts a new point. A short beep means it understood. If the phone speaks, check what it says.
                </p>
              </div>
            </td>
          </tr>
        </tfoot>
        <tbody>
          <tr>
            <td>
              <Row n={1} name="Point" hint="new point" />
              {card.fields.map((f, i) => (
                <FieldRow key={f.id} n={i + 2} f={f} />
              ))}
              {card.fields.length === 0 ? (
                <p className="py-2 text-[17px] font-bold">
                  Nothing on this layer can be filled by voice. Use the screen for its questions.
                </p>
              ) : null}
              {card.byTouch.length > 0 ? (
                <p className="mt-3 text-[14px]">
                  <strong>On the screen, not by voice:</strong> {card.byTouch.join(', ')}.
                </p>
              ) : null}
              {unsayable.length > 0 ? (
                <p className="mt-1 text-[14px]">
                  <strong>Cannot be said (a command or field name is inside), use the screen:</strong> {unsayable.join('; ')}.
                </p>
              ) : null}
              {starred ? (
                <p className="mt-1 text-[14px]">* Has a number. If the phone does not take it, pick it on the screen.</p>
              ) : null}
              <p className="mt-2 text-[12px]">English only. Say whole words, one answer at a time or several together.</p>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  );
}

function Row({ n, name, hint, children }: { n: number; name: string; hint?: string; children?: React.ReactNode }) {
  return (
    <div className="break-inside-avoid border-b border-black/40 py-1.5">
      <p className="text-[22px] font-extrabold uppercase leading-tight">
        {n}. {name}
        {hint ? <span className="ml-2 text-[16px] font-normal normal-case">{hint}</span> : null}
      </p>
      {children}
    </div>
  );
}

function FieldRow({ n, f }: { n: number; f: VoiceCardField }) {
  const hint = [
    f.sayAs ? `say: ${f.sayAs}` : '',
    f.range,
    f.required ? 'required' : '',
    f.sometimes ? 'only when it applies' : '',
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <Row n={n} name={f.label} hint={hint}>
      {f.kind === 'pick' ? (
        <>
          <ul className="mt-1 columns-2 gap-6 text-[18px] leading-snug">
            {f.choices.map((c) => (
              <li key={c} className="break-inside-avoid">
                &bull; {c}
                {f.numberChoices.includes(c) ? ' *' : ''}
              </li>
            ))}
          </ul>
          {f.moreChoices > 0 ? <p className="text-[14px]">&hellip; and {f.moreChoices} more, as they appear in the app</p> : null}
        </>
      ) : f.kind === 'yesno' ? (
        <p className="text-[18px]">
          &ldquo;{f.spoken} yes&rdquo; &bull; &ldquo;{f.spoken} no&rdquo;
        </p>
      ) : f.kind === 'text' ? (
        <p className="text-[17px]">
          &ldquo;{f.spoken}&rdquo; then talk. Don&rsquo;t say point, done, save or a field name in it.
        </p>
      ) : (
        <p className="text-[18px]">&ldquo;{f.example}&rdquo;</p>
      )}
    </Row>
  );
}
