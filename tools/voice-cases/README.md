# Shared voice cases

One list of spoken phrases and what the phones must make of them, run by every place that has a copy of the voice rules:

- Web: `apps/portal-web/src/lib/voice-shared-cases.spec.ts`, against `apps/portal-web/src/lib/voice-rules.ts`. That copy decides what the printable voice card may print, so it must agree with the phones.
- Android: `SharedVoiceCasesTest` in `clients/android/feature/forms`, against the real `VoiceParser`.
- iPhone: `SharedVoiceCasesTests`, against the real parser (added with the next iPhone change).

Add a case here when a rule changes or a bug is found, and every platform picks it up. A failing case on one platform and not the others means the copies have drifted: fix the one that is wrong.

## File format (`voice-cases.json`)

- `form`: the form schema the cases run against (the Transect form the Android test uses).
- `vocabulary`: the question ids voice offers for that form, in order.
- `vocabularies`: small forms (`questions`) and the ids voice offers for each (`offered`), for rules about which questions are offered at all.
- `numbers`: `words` (the recognizer's words) and `value` (a number, or `null` when it must be refused).
- `cases`: each has a `say` phrase, an optional `filled` list of question ids already answered, and one of
  - `answers`: the answers it gives, as `id=value` (value as text: `40`, `2.5`, `true`, the pick value). Only answers are compared.
  - `types`: the full list of results: `answer`, `newPoint`, `undo`, `repeat`, `done`, `pause`, `resume`, `note`, `unrecognized`. With `noteText`, the text of the note.
  - `rejected`: true when no answer is stored and at least one `unrecognized` comes back.
  - `reasonStartsWith`: with `rejected`, the spoken reason must start with this (the phones say "which field, X or Y" when a bare entry is on two lists).
  - `assumed`: true when the first answer was a guess (no field name said).
