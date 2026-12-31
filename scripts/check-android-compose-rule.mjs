#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fail when an Android UI test builds its own Compose rule or waits with a
// bare waitForIdle(), instead of using the shared helper.
//
//   node scripts/check-android-compose-rule.mjs              # check this checkout
//   node scripts/check-android-compose-rule.mjs --self-test  # fixtures, then this checkout
//
// Why: the plain Compose test rules run screen effects on an unconfined test
// dispatcher, so an effect that waited on background work carried on along
// that thread (two off-thread crashes in emulator runs). fieldComposeRule()
// and fieldEmptyComposeRule() in ComposeRules.kt give each rule a standard
// test dispatcher, and fieldSettle() runs the effects that dispatcher
// queues; a bare waitForIdle() does not, so a check that something is absent
// could pass before the effect that would break it had run.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = join(root, 'clients/android');
const HELPER_PATH = 'clients/android/app/src/androidTest/kotlin/org/gratisgis/field/ComposeRules.kt';

// An import of any rule factory from the junit4 package is refused too, which also catches an aliased import
// (`import ...createComposeRule as rule`) that the call check would miss. fieldComposeRule() needs no import.
const RULES = [
  { re: /\bimport\s+androidx\.compose\.ui\.test\.junit4\.create\w*/, why: 'imports a Compose rule factory; use fieldComposeRule() or fieldEmptyComposeRule() from ComposeRules.kt' },
  { re: /\bcreate(Android|Empty)?ComposeRule\s*[<(]/, why: 'builds its own Compose rule; use fieldComposeRule() or fieldEmptyComposeRule()' },
  { re: /\bwaitForIdle\s*\(/, why: 'waits with a bare waitForIdle(); use fieldSettle(), which also runs the queued effects' },
];

/** Problems in one file's text, as { line, why }. Comment lines and trailing comments are not code. */
export function problemsIn(text, path = 'Test.kt') {
  if (path.replace(/\\/g, '/') === HELPER_PATH) return [];
  const out = [];
  let inBlock = false;
  text.split('\n').forEach((raw, i) => {
    let code = raw;
    if (inBlock) {
      const end = code.indexOf('*/');
      if (end === -1) return;
      inBlock = false;
      code = code.slice(end + 2);
    }
    // Blank string literals first: "image/*" or "http://x" must not start a comment, and a string that mentions
    // waitForIdle() is not a call.
    code = code.replace(/"""(.*?)"""/g, '""').replace(/"(\\.|[^"\\])*"/g, '""');
    // Drop block comments that open and close on the line, then one that opens and runs on.
    code = code.replace(/\/\*.*?\*\//g, '');
    const open = code.indexOf('/*');
    if (open !== -1) { code = code.slice(0, open); inBlock = true; }
    code = code.replace(/\/\/.*$/, '');
    if (code.trim().startsWith('*')) return;
    for (const r of RULES) if (r.re.test(code)) out.push({ line: i + 1, why: r.why });
  });
  return out;
}

/** Every .kt file under a src/androidTest folder anywhere in the Android project. */
function* ktFiles(dir, inAndroidTest = false) {
  for (const name of readdirSync(dir)) {
    if (name === 'build' || name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) yield* ktFiles(p, inAndroidTest || name === 'androidTest');
    else if (inAndroidTest && name.endsWith('.kt')) yield p;
  }
}

function selfTest() {
  const bad = [
    'val compose = createComposeRule()',
    '  val compose = createEmptyComposeRule()',
    '@get:Rule val compose = createAndroidComposeRule<MainActivity>()',
    '@get:Rule val compose = createAndroidComposeRule(MainActivity::class.java)',
    'import androidx.compose.ui.test.junit4.createComposeRule',
    'import androidx.compose.ui.test.junit4.createEmptyComposeRule as rule',
    '    compose.waitForIdle()',
    '    compose.waitForIdle ()',
    'val x = 1 /* note */ ; compose.waitForIdle()',
    'val t = "image/*"; compose.waitForIdle()',
    'val u = "http://x"; compose.waitForIdle()',
  ];
  const good = [
    'val compose = fieldComposeRule()',
    'compose.fieldSettle()',
    'InstrumentationRegistry.getInstrumentation().waitForIdleSync()',
    '// a bare waitForIdle() is not enough here',
    ' * createComposeRule() is what the helper wraps',
    '/* waitForIdle() */',
    'val a = 1 // compose.waitForIdle()',
    'val m = "call waitForIdle() here"',
  ];
  for (const b of bad) if (problemsIn(b).length === 0) { console.error(`self-test: not flagged: ${b}`); process.exit(1); }
  for (const g of good) if (problemsIn(g).length !== 0) { console.error(`self-test: flagged by mistake: ${g}`); process.exit(1); }
  const multi = ['/*', ' compose.waitForIdle()', '*/', 'compose.waitForIdle()'].join('\n');
  const lines = problemsIn(multi).map((p) => p.line);
  if (lines.length !== 1 || lines[0] !== 4) { console.error(`self-test: block comment handled wrongly: ${lines}`); process.exit(1); }
  if (problemsIn('compose.waitForIdle()', HELPER_PATH.replace(/\//g, '\\')).length !== 0) { console.error('self-test: the helper file must be exempt with Windows separators'); process.exit(1); }
  if (problemsIn('compose.waitForIdle()', HELPER_PATH).length !== 0) { console.error('self-test: the helper file must be exempt'); process.exit(1); }
}

if (process.argv.includes('--self-test')) selfTest();

let failed = 0;
for (const file of ktFiles(androidDir)) {
  for (const p of problemsIn(readFileSync(file, 'utf8'), relative(root, file))) {
    console.error(`${relative(root, file)}:${p.line}: ${p.why}`);
    failed++;
  }
}
if (failed) {
  console.error(`\n${failed} problem(s). See the header of scripts/check-android-compose-rule.mjs.`);
  process.exit(1);
}
