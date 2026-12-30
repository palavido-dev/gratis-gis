// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { FieldChipInput } from '@/components/field-chip-input';
import { PopupBodyEditor } from '@/app/items/[id]/map/popup-body-editor';

const FIELDS = ['situs', 'owner', 'acres', 'notes'];
const LABELS = { situs: 'Site address', owner: 'Owner' };
const SAMPLE = { situs: '418 Maple Ave', owner: 'Ana Reyes', acres: 0.86, notes: 'Corner lot' };

/** `?body=` and `?title=` open the editors on stored text. The stored text is shown under each editor. */
export function EditorsFixture() {
  const [ready, setReady] = useState(false);
  const [body, setBody] = useState('');
  const [title, setTitle] = useState('');
  const [writes, setWrites] = useState(0);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setBody(q.get('body') ?? '');
    setTitle(q.get('title') ?? '');
    setReady(true);
  }, []);
  if (!ready) return null;
  return (
    <main className="mx-auto w-full max-w-sm space-y-6 bg-surface-1 p-3">
      <section>
        <PopupBodyEditor
          value={body}
          onChange={(v) => {
            setBody(v);
            setWrites((n) => n + 1);
          }}
          fields={FIELDS}
          labels={LABELS}
          sampleProperties={SAMPLE}
          placeholder="Write the popup text"
        />
        <pre data-testid="body-value" className="mt-2 whitespace-pre-wrap break-all text-[11px]">{body}</pre>
        <span data-testid="body-writes" className="text-[11px]">{writes}</span>
      </section>
      <section>
        <FieldChipInput value={title} onChange={setTitle} fields={FIELDS} labels={LABELS} ariaLabel="Popup title" placeholder="Title" />
        <pre data-testid="title-value" className="mt-2 whitespace-pre-wrap break-all text-[11px]">{title}</pre>
      </section>
    </main>
  );
}
