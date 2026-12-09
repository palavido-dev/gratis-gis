#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fail when a tracked text file still holds a merge conflict marker.
//
//   node scripts/check-conflict-markers.mjs
//   node scripts/check-conflict-markers.mjs --self-test
//
// A marker is a line that starts with seven `<`, seven `>` or seven `=`
// (the last only when nothing follows on the line), the way git writes
// them. Lines inside a fenced code block of a Markdown file are skipped,
// since a doc may show one on purpose. Binary files and lock files are
// skipped.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const OPEN = /^<{7}( |$)/;
const CLOSE = /^>{7}( |$)/;
const MID = /^={7}$/;
const SKIP_FILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$|\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|parquet|bin)$/i;

/** Marker lines of `text` as `[lineNumber, line]` pairs. */
export function markerLines(text, markdown) {
  const out = [];
  let fenced = false;
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (markdown && /^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) return;
    if (OPEN.test(line) || CLOSE.test(line) || MID.test(line)) out.push([i + 1, line]);
  });
  return out;
}

function selfTest() {
  const bad = ['a', '<<<<<<< HEAD', 'x', '=======', 'y', '>>>>>>> main', 'b'].join('\n');
  const found = markerLines(bad, false);
  if (found.length !== 3) throw new Error(`expected 3 markers, got ${found.length}`);
  const clean = ['# Title', '=======', 'text', '====== six', '<<<<<< six'].join('\n');
  // A setext heading underline is longer than seven only by choice; the
  // bare seven-equals line is still a marker outside a fence.
  if (markerLines(clean, true).length !== 1) throw new Error('setext line check failed');
  const fenced = ['```', '<<<<<<< HEAD', '=======', '>>>>>>> x', '```'].join('\n');
  if (markerLines(fenced, true).length !== 0) throw new Error('fenced markers must be skipped');
  console.log('conflict marker self-test: ok');
}

if (process.argv.includes('--self-test')) {
  selfTest();
  process.exit(0);
}

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0')
  .filter((f) => f && !SKIP_FILE.test(f));
const problems = [];
for (const f of files) {
  let buf;
  try {
    buf = readFileSync(f);
  } catch {
    continue;
  }
  if (buf.includes(0)) continue;
  for (const [n, line] of markerLines(buf.toString('utf8'), /\.md$/i.test(f))) {
    problems.push(`${f}:${n}: ${line}`);
  }
}
if (problems.length > 0) {
  console.error('Leftover merge conflict markers:');
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`No conflict markers in ${files.length} tracked files.`);
