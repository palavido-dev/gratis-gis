#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Reads the server CSV that monitor.sh wrote and prints peak and typical
// CPU, memory, disk and Postgres connection numbers as a Markdown table.
//   node tools/loadtest/summarize.mjs results/run1-server.csv

import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('usage: summarize.mjs <server.csv>'); process.exit(2); }
const [head, ...lines] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
const cols = head.split(',');
const rows = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
if (rows.length === 0) { console.error('no samples'); process.exit(1); }

const col = (k) => rows.map((r) => Number(r[k])).filter((n) => Number.isFinite(n) && n >= 0);
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const line = (name, k, unit) => {
  const a = col(k);
  if (a.length === 0) return `| ${name} | - | - | - |`;
  return `| ${name} | ${pct(a, 50).toFixed(1)}${unit} | ${pct(a, 95).toFixed(1)}${unit} | ${Math.max(...a).toFixed(1)}${unit} |`;
};
const memTotal = col('mem_total_mb')[0];
console.log(`Server samples: ${rows.length}, from ${rows[0].time} to ${rows.at(-1).time}`);
console.log('');
console.log('| Measure | median | p95 | peak |');
console.log('| --- | --- | --- | --- |');
console.log(line('CPU busy', 'cpu_pct', ' %'));
console.log(line('Load average (1 min)', 'load1', ''));
console.log(line(`Memory used (of ${memTotal} MB)`, 'mem_used_mb', ' MB'));
console.log(line('Swap used', 'swap_used_mb', ' MB'));
console.log(line('Disk read', 'disk_read_mbps', ' MB/s'));
console.log(line('Disk write', 'disk_write_mbps', ' MB/s'));
console.log(line('Postgres connections', 'pg_connections', ''));
console.log(line('Postgres active queries', 'pg_active', ''));
console.log(line('Postgres sessions waiting on a lock', 'pg_lock_waiting', ''));
console.log(line('Postgres sessions idle in a transaction', 'pg_idle_in_txn', ''));
const hot = {};
for (const r of rows) if (r.top_container) hot[r.top_container] = (hot[r.top_container] ?? 0) + 1;
const top = Object.entries(hot).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, c]) => `${n} (${c} samples)`).join(', ');
if (top) console.log(`\nBusiest containers: ${top}`);
