# Form conformance cases

The web client and the server run the form evaluator in this package as
TypeScript. The Android app runs the same code as the field engine
bundle (`packages/field-engine`) inside QuickJS, which is a different
JavaScript engine with its own case mapping, number printing and string
handling. These cases are the frozen answers both must give.

## A case

`cases/<name>.json`:

```json
{
  "name": "<same as the file name>",
  "description": "what the case is about, in a sentence",
  "form": { "schemaVersion": 1, "id": "...", "title": "...", "questions": [] },
  "response": {},
  "expected": {
    "visible": { "<question path>": true },
    "required": { "<question path>": false },
    "calculated": {},
    "violations": [{ "questionId": "...", "message": "..." }]
  }
}
```

- `visible` and `required` come from `evaluateFormState`, one entry per
  question occurrence. Inside a repeat group the path is `group[0].child`.
- `calculated` is the whole response after `applyCalculations`.
- `violations` is `validate(form, response).errors`, in order, reduced to
  `questionId` and `message`.
- All four are computed from the response as written in the file, and the
  values are what comes back through JSON (so a division by zero is
  `null`).

Keep cases free of the clock: `today` and `now` read the current time and
would give a different answer every day.

## Who runs them

| Where | What | Job |
| --- | --- | --- |
| `packages/form-schema/src/conformance.spec.ts` | The TypeScript implementation against the files, and the freeze check below | web unit tests |
| `packages/field-engine/src/bundle.spec.ts` | The built bundle in a bare `node:vm` context | web unit tests |
| `clients/android/core/engine/src/androidTest/.../ConformanceTest.kt` | The bundle in QuickJS on the emulator, the real phone path | `Android emulator` |

The emulator test reads this directory straight from the repo (it is added
to the test APK's assets), so there is no second copy to drift. Each suite
also checks that a deliberately broken case is reported.

## Adding a case

1. Write a file in `cases/` with `name`, `description`, `form` and
   `response`. Leave `expected` out.
2. Run `pnpm -C packages/form-schema conformance:write`. It fills in
   `expected` from the TypeScript implementation and rewrites
   `cases.lock.json`. Read what it wrote: a case freezes whatever the
   TypeScript does, including a mistake.
3. If the emulator test fails for the new case, the two engines disagree.
   That is the bug this directory exists to find. Fix the engine or the
   evaluator; do not edit the case to match.

## The freeze rule

A case changes only in a commit that bumps `ENGINE_VERSION`
(`packages/form-schema/src/engine-version.ts`), because a changed answer
is a change in what a form evaluates to, and an installed app must be able
to tell that it is older than the form.

`cases.lock.json` records the version and a hash of every case file. The
spec fails when the hash moves while `ENGINE_VERSION` equals the recorded
one, and `conformance:write` refuses to update the lock in that state. So
the sequence for a deliberate change is: bump `ENGINE_VERSION` (and
register the behaviour change in that file), run `conformance:write`,
commit the cases, the lock and the bump together.

Adding a new case counts as a change. It does not need a real behaviour
change behind it, but it does need the bump.

## Feature cases

`feature-cases/<name>.json` are the same idea for the layer side: what
`feature.validate` says about a layer's fields and one set of attributes
(coercion of text to number, boolean and date, domains, ranges, required
fields, string length). A case holds `name`, `description`, `fields`,
`properties`, `options` and `expected`, which is the whole `result` of
`feature.validate` (`ok`, `violations`, `unknownFields`, `value`).

| Where | What |
| --- | --- |
| `packages/field-engine/src/feature-conformance.spec.ts` | The TypeScript against the files, and the freeze (`feature-cases.lock.json`) |
| `packages/field-engine/src/bundle.spec.ts` | The built bundle in a bare `node:vm` context |
| `ConformanceTest.kt` (`everyFeatureCaseGivesTheRecordedAnswer`) | The bundle in QuickJS on the emulator |

Add a case the same way as a form case, but run
`pnpm -C packages/field-engine conformance:write`. A case changes only in
a commit that bumps `ENGINE_VERSION`. Note that text length counts UTF-16
code units (an emoji counts as 2), which the cases freeze as it is today.
