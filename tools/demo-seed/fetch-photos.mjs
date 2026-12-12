#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Downloads sample photos for the demo records from Wikimedia Commons, public
// domain and CC0 only, and writes a credits file next to them. Nothing is
// committed to the repo: run it where the seed runs, then point the seed at
// the folder with --photos.
//
//   node tools/demo-seed/fetch-photos.mjs --out ./demo-photos
//
// Look through the folder before seeding. Search results are not curated, so
// delete any image that does not fit and rerun with --only <name> to refetch.
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ALLOWED = /^(cc0|cc-zero|public domain|pd\b|pd-|pdm)/i;
const QUERIES = {
  'tree-good': ['street tree sidewalk', 'willow oak street', 'london planetree street', 'tree lined street autumn'],
  'tree-poor': ['tree trunk decay fungus', 'hollow tree trunk cavity', 'tree dieback crown dead branches'],
  'tree-dead': ['dead tree standing', 'dead oak tree', 'dead tree trunk bare branches'],
  'tree-risk': ['tree fallen on road', 'tree leaning over house', 'broken tree limb hanging'],
  'sign-damaged': ['bent stop sign', 'vandalized stop sign', 'rusty stop sign', 'faded road sign'],
  'park-hazard': ['broken playground equipment', 'rusty playground', 'broken park bench'],
  'park-playground': ['playground slide park', 'city park playground'],
  'invasive-insect': ['spotted lanternfly', 'emerald ash borer', 'spongy moth caterpillar'],
  'invasive-plant': ['Japanese knotweed', 'tree of heaven Ailanthus', 'kudzu vine', 'garlic mustard'],
  'sidewalk-bad': ['cracked sidewalk', 'uneven sidewalk tree roots', 'broken sidewalk'],
  'ramp-bad': ['curb ramp', 'curb cut sidewalk', 'wheelchair ramp curb'],
  'barrier-severe': ['utility pole in sidewalk', 'sidewalk obstruction', 'blocked sidewalk'],
};
const SKIP_TITLE = /(plate|patent|diary|diaries|engraving|illustration|drawing|painting|\bart\.|volume|page \d|map of|book|journal|poster)/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PER_NAME = 3;

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const out = opt('--out', './demo-photos');
const only = opt('--only', '') ? opt('--only', '').split(',') : Object.keys(QUERIES);
mkdirSync(out, { recursive: true });

const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'GratisGIS-demo-seed/1.0 (sample photos for an open source GIS demo)';
// Credits are plain text: drop everything from the first angle bracket on each side.
const strip = (s) => String(s ?? '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();

async function search(q) {
  const u = new URL(API);
  Object.entries({
    action: 'query', format: 'json', generator: 'search', gsrnamespace: '6', gsrsearch: `${q} filetype:bitmap`,
    gsrlimit: '25', prop: 'imageinfo', iiprop: 'url|mime|size|extmetadata', iiurlwidth: '1280',
  }).forEach(([k, v]) => u.searchParams.set(k, v));
  let res;
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(1500 * (attempt + 1));
    res = await fetch(u, { headers: { 'User-Agent': UA } });
    if (res.status !== 429) break;
  }
  if (!res.ok) throw new Error(`Commons search failed: ${res.status}`);
  const j = await res.json();
  return Object.values(j.query?.pages ?? {})
    .map((p) => ({ title: p.title, info: p.imageinfo?.[0] }))
    .filter((p) => !SKIP_TITLE.test(p.title))
    .filter((p) => p.info && p.info.mime === 'image/jpeg' && p.info.width >= 900)
    .filter((p) => ALLOWED.test(strip(p.info.extmetadata?.LicenseShortName?.value)));
}

const credits = [];
for (const name of only) {
  const queries = QUERIES[name];
  if (!queries) { console.log(`unknown photo name ${name}`); continue; }
  const seen = new Set();
  let n = 0;
  for (const q of queries) {
    if (n >= PER_NAME) break;
    for (const hit of await search(q)) {
      if (n >= PER_NAME || seen.has(hit.title)) continue;
      seen.add(hit.title);
      const file = join(out, `${name}-${n + 1}.jpg`);
      if (!existsSync(file)) {
        await sleep(1500);
        const img = await fetch(hit.info.thumburl ?? hit.info.url, { headers: { 'User-Agent': UA } });
        if (!img.ok) continue;
        const bytes = Buffer.from(await img.arrayBuffer());
        // Only keep a real JPEG of a sane size. 'wx' refuses to overwrite a file
        // that appeared since the check above.
        if (bytes.length < 5000 || bytes.length > 15_000_000 || bytes[0] !== 0xff || bytes[1] !== 0xd8) continue;
        try { writeFileSync(file, bytes, { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      n += 1;
      credits.push(`- ${name}-${n}.jpg: ${hit.title.replace(/^File:/, '')}, ${strip(hit.info.extmetadata?.Artist?.value) || 'unknown author'}, ${strip(hit.info.extmetadata?.LicenseShortName?.value)}, ${hit.info.descriptionurl}`);
      console.log(`${name}-${n}.jpg  ${hit.title}`);
    }
  }
  if (n === 0) console.log(`no public domain match for ${name}`);
}
if (!opt('--only', '')) writeFileSync(join(out, 'CREDITS.md'), `# Photo credits\n\nPublic domain or CC0 images from Wikimedia Commons.\n\n${credits.join('\n')}\n`);
else console.log('\nCredits (append to CREDITS.md):\n' + credits.join('\n'));
