#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Every form question type must be answerable on the web, on Android and on
// iPhone. This is the cheap guard that runs on every pull request.
//
//   node scripts/check-question-type-parity.mjs              # check
//   node scripts/check-question-type-parity.mjs --print      # show the gaps found
//   node scripts/check-question-type-parity.mjs --self-test  # fixtures only
//
// It reads the type list from the form schema and works out, per surface,
// which types cannot be answered:
//   web      a type in UNCAPTURABLE_QUESTION_TYPES, or with no `case` in the
//            form renderer (apps/portal-web/src/components/form-runtime.tsx)
//   android  what `kindOf` in FormModel.kt does with it
//   ios      what `kindOf` in FormModel.swift does with it
// A type the phone's `kindOf` does not name at all falls to the default and
// is a gap. A type mapped to SKIPPED (not drawn) is a gap too, except
// `hidden`, which is not meant to be drawn. A type that works except inside a
// repeating group is the gap `type@repeat`; a select question whose pick list
// is not on the phone is `select-one@picklist-offline` (and select-many).
//
// docs/question-type-exceptions.json lists today's gaps per surface. The
// check fails when
//   - a gap is not in the list (a new type, or something that stopped working),
//   - a listed gap is no longer a gap (so the list can only shrink), or
//   - the two phones differ (a type one phone answers and the other does not),
//     which no list entry can excuse.
// The goal state is an empty list.
//
// The same list is the one the per-surface tests read (see
// fixtures/every-question-type.json and the Android and iPhone form tests).

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = 'packages/form-schema/src/index.ts';
const WEB = 'apps/portal-web/src/components/form-runtime.tsx';
const ANDROID = 'clients/android/feature/forms/src/main/kotlin/org/gratisgis/field/feature/forms/model/FormModel.kt';
const IOS = 'clients/ios/GratisField/Core/Forms/FormModel.swift';
const EXCEPTIONS = 'docs/question-type-exceptions.json';

/** Types a renderer deliberately does not draw as an input. */
const NOT_AN_INPUT = new Set(['hidden']);

export function questionTypes(schemaSource) {
  const m = /export const QUESTION_TYPES = \[([\s\S]*?)\] as const;/.exec(schemaSource);
  if (!m) throw new Error('QUESTION_TYPES not found in the form schema');
  return [...m[1].matchAll(/^\s*'([a-z-]+)'/gm)].map((x) => x[1]);
}

export function uncapturableTypes(schemaSource) {
  const m = /UNCAPTURABLE_QUESTION_TYPES[^=]*=\s*new Set<QuestionType>\(\[([\s\S]*?)\]\)/.exec(schemaSource);
  if (!m) throw new Error('UNCAPTURABLE_QUESTION_TYPES not found in the form schema');
  return [...m[1].matchAll(/'([a-z-]+)'/g)].map((x) => x[1]);
}

export function webGaps(types, schemaSource, rendererSource) {
  const uncapturable = new Set(uncapturableTypes(schemaSource));
  const cased = new Set([...rendererSource.matchAll(/case '([a-z-]+)':/g)].map((x) => x[1]));
  return types.filter((t) => uncapturable.has(t) || !cased.has(t));
}

/** The text of `kindOf`: from its declaration to the next doc comment or function. */
function kindOfBody(source, startRe, endRe) {
  const start = startRe.exec(source);
  if (!start) throw new Error(`kindOf not found (${startRe})`);
  const rest = source.slice(start.index);
  const end = endRe.exec(rest.slice(10));
  return end ? rest.slice(0, end.index + 10) : rest;
}

/** Rows of a kindOf: the type names on a line and what the line returns. */
function rows(body, lineRe) {
  const out = [];
  for (const line of body.split('\n')) {
    const m = lineRe.exec(line);
    if (!m) continue;
    const names = [...m[1].matchAll(/"([a-z-]+)"/g)].map((x) => x[1]);
    out.push({ names, rhs: m[2] });
  }
  return out;
}

function classify(types, rowList, unsupportedWord, skippedWord) {
  const gaps = new Set();
  const named = new Set();
  for (const { names, rhs } of rowList) {
    for (const t of names) {
      named.add(t);
      const onlyUnsupported = rhs.includes(unsupportedWord) && !/hasInlineChoices|insideRepeat|isRepeat|repeat\)/.test(rhs);
      const onlySkipped = rhs.includes(skippedWord) && !/insideRepeat/.test(rhs);
      if (/insideRepeat/.test(rhs) && rhs.includes(unsupportedWord) && t !== 'page') gaps.add(`${t}@repeat`);
      if (/hasInlineChoices/.test(rhs) && rhs.includes(unsupportedWord)) gaps.add(`${t}@picklist-offline`);
      if (onlyUnsupported) gaps.add(t);
      if (onlySkipped && !NOT_AN_INPUT.has(t)) gaps.add(t);
    }
  }
  for (const t of types) if (!named.has(t)) gaps.add(t);
  return [...gaps];
}

export function androidGaps(types, source) {
  const body = kindOfBody(source, /internal fun kindOf\(/, /\/\*\*[^*]|\n  (?:internal |private )?fun /);
  const rowList = rows(body, /^\s*((?:"[a-z-]+"\s*,\s*)*"[a-z-]+")\s*->\s*(.*)$/);
  return classify(types, rowList, 'UNSUPPORTED', 'SKIPPED');
}

export function iosGaps(types, source) {
  const body = kindOfBody(source, /static func kindOf\(/, /\/\/\/ |\n    static func /);
  const rowList = rows(body, /^\s*case\s+((?:"[a-z-]+"\s*,\s*)*"[a-z-]+")\s*:\s*return\s+(.*)$/);
  return classify(types, rowList, '.unsupported', '.skipped');
}

const sorted = (a) => [...a].sort();

/** A gap that depends on the situation, not on the type: the pick list never reached the phone. */
const isSituation = (g) => g.endsWith('@picklist-offline');

/**
 * The problems with the gaps found against the list. Empty when it all agrees.
 * `listed` is the exceptions file: `web`, `android` and `ios` hold type gaps,
 * `situations.android` and `situations.ios` hold the pick-list situations.
 */
export function problems(found, listed) {
  const out = [];
  const lists = {
    web: new Set(listed.web ?? []),
    android: new Set(listed.android ?? []),
    ios: new Set(listed.ios ?? []),
    'android situation': new Set(listed.situations?.android ?? []),
    'ios situation': new Set(listed.situations?.ios ?? []),
  };
  const foundSets = {
    web: new Set(found.web.filter((g) => !isSituation(g))),
    android: new Set(found.android.filter((g) => !isSituation(g))),
    ios: new Set(found.ios.filter((g) => !isSituation(g))),
    'android situation': new Set(found.android.filter(isSituation)),
    'ios situation': new Set(found.ios.filter(isSituation)),
  };
  for (const surface of Object.keys(lists)) {
    const f = foundSets[surface];
    const l = lists[surface];
    for (const g of sorted(f)) {
      if (!l.has(g)) {
        out.push(`${surface}: "${g}" cannot be answered and is not in ${EXCEPTIONS}. Build it, or list it there.`);
      }
    }
    for (const g of sorted(l)) {
      if (!f.has(g)) {
        out.push(`${surface}: "${g}" is listed in ${EXCEPTIONS} but is answerable now. Delete it from the list.`);
      }
    }
  }
  const a = new Set(found.android);
  const i = new Set(found.ios);
  for (const g of sorted(new Set([...a, ...i]))) {
    if (a.has(g) !== i.has(g)) {
      const without = a.has(g) ? 'Android' : 'iPhone';
      out.push(`phones differ: "${g}" cannot be answered on ${without} only. Both phones must match.`);
    }
  }
  return out;
}

function readText(rel) {
  return readFileSync(join(ROOT, rel), 'utf8');
}

export function gather() {
  const schema = readText(SCHEMA);
  const types = questionTypes(schema);
  return {
    types,
    found: {
      web: webGaps(types, schema, readText(WEB)),
      android: androidGaps(types, readText(ANDROID)),
      ios: iosGaps(types, readText(IOS)),
    },
  };
}

function selfTest() {
  const schema = `export const QUESTION_TYPES = [\n  'text',\n  'video', // x\n  'hidden',\n  'route',\n  'photo',\n  'select-one',\n  'banner',\n] as const;\nexport const UNCAPTURABLE_QUESTION_TYPES: ReadonlySet<QuestionType> =\n  new Set<QuestionType>([\n    'route',\n  ]);`;
  const types = questionTypes(schema);
  const assert = (cond, msg) => {
    if (!cond) {
      console.error(`self-test failed: ${msg}`);
      process.exit(1);
    }
  };
  assert(types.join() === 'text,video,hidden,route,photo,select-one,banner', 'type list');
  assert(uncapturableTypes(schema).join() === 'route', 'uncapturable list');
  const web = webGaps(types, schema, "case 'text': case 'video': case 'hidden': case 'route': case 'photo': case 'select-one':");
  assert(sorted(web).join() === 'banner,route', `web gaps: ${web}`);
  const kt = [
    'internal fun kindOf(',
    '    when (type) {',
    '      "text" -> QuestionKind.TEXT',
    '      "select-one" -> if (hasInlineChoices) QuestionKind.SELECT_ONE else QuestionKind.UNSUPPORTED',
    '      "photo" -> if (insideRepeat) QuestionKind.UNSUPPORTED else QuestionKind.PHOTO',
    '      "hidden", "banner" -> QuestionKind.SKIPPED',
    '      else -> QuestionKind.UNSUPPORTED',
    '    }',
    '',
    '  /** next */',
  ].join('\n');
  const a = androidGaps(types, kt);
  assert(sorted(a).join() === 'banner,photo@repeat,route,select-one@picklist-offline,video', `android gaps: ${a}`);
  const sw = [
    'static func kindOf(',
    '        switch type {',
    '        case "text": return .text',
    '        case "select-one": return hasInlineChoices ? .selectOne : .unsupported',
    '        case "photo": return insideRepeat ? .unsupported : .photo',
    '        case "hidden", "banner": return .skipped',
    '        default: return .unsupported',
    '        }',
    '',
    '    /// next',
  ].join('\n');
  const s = iosGaps(types, sw);
  assert(sorted(s).join() === 'banner,photo@repeat,route,select-one@picklist-offline,video', `ios gaps: ${s}`);
  const found = { web: ['route'], android: ['route', 'video', 'select-one@picklist-offline'], ios: ['route', 'select-one@picklist-offline'] };
  const p = problems(found, { web: ['route'], android: ['route', 'video'], ios: ['route'], situations: { android: ['select-one@picklist-offline'], ios: ['select-one@picklist-offline'] } });
  assert(p.length === 1 && p[0].startsWith('phones differ: "video"'), `phone drift: ${p}`);
  const p2 = problems({ web: [], android: [], ios: [] }, { web: ['route'], android: [], ios: [] });
  const p4 = problems({ web: [], android: ['select-one@picklist-offline'], ios: ['select-one@picklist-offline'] }, { web: [], android: ['select-one@picklist-offline'], ios: [] });
  assert(p4.some((m) => m.startsWith('android situation: "select-one@picklist-offline" cannot be answered')), `a situation not listed as one: ${p4}`);
  assert(p2.length === 1 && p2[0].includes('answerable now'), 'stale entry');
  const p3 = problems({ web: ['x'], android: [], ios: [] }, { web: [] });
  assert(p3.length === 1 && p3[0].includes('not in'), 'new gap');
  console.log('self-test ok');
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) return selfTest();
  const { found } = gather();
  if (args.includes('--print')) {
    const out = {
      web: sorted(found.web.filter((g) => !isSituation(g))),
      android: sorted(found.android.filter((g) => !isSituation(g))),
      ios: sorted(found.ios.filter((g) => !isSituation(g))),
      situations: { android: sorted(found.android.filter(isSituation)), ios: sorted(found.ios.filter(isSituation)) },
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (!existsSync(join(ROOT, EXCEPTIONS))) {
    console.error(`${EXCEPTIONS} is missing`);
    process.exit(1);
  }
  const listed = JSON.parse(readText(EXCEPTIONS));
  const bad = problems(found, listed);
  if (bad.length > 0) {
    console.error('Question types are not answerable everywhere:\n');
    for (const b of bad) console.error(`  - ${b}`);
    console.error('\nEvery question type must be answerable on the web, on Android and on iPhone (docs/question-type-exceptions.json lists what is still open).');
    process.exit(1);
  }
  const types = new Set([...found.web, ...found.android, ...found.ios].filter((g) => !isSituation(g)));
  const situations = new Set([...found.android, ...found.ios].filter(isSituation));
  console.log(`question types ok: ${types.size} listed gap${types.size === 1 ? '' : 's'} (types, per surface and inside repeats), ${situations.size} pick-list situation${situations.size === 1 ? '' : 's'}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
