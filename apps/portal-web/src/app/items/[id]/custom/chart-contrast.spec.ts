// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Text drawn inside a dashboard tile has to reach 4.5:1 on the tile.
 * Charts are SVG, which the page-level checks cannot see into, so these
 * read the source for the three ways a measured pass found it missing
 * (#1550): axis titles left in Recharts' default grey (3.9:1), pie
 * percent labels coloured like their slice (3.1 to 3.2:1 for green and
 * amber), and attribute-table controls with a portal background but no
 * text colour of their own (1.1:1 in a dark portal around a light app).
 */
const here = __dirname;
const runtime = readFileSync(join(here, 'runtime-client.tsx'), 'utf8');
const table = readFileSync(join(here, '..', 'map', 'attribute-table.tsx'), 'utf8');

describe('dashboard text contrast (source)', () => {
  it('gives every axis title a fill instead of the library grey', () => {
    const titles = runtime.match(/label: \{ value: [xy]Label.*\} \}/g) ?? [];
    expect(titles.length).toBeGreaterThanOrEqual(6);
    for (const t of titles) expect(t).toContain('fill: CHART_AXIS_TITLE_FILL');
  });

  it('draws pie percent labels in the app text colour, not the slice colour', () => {
    const start = runtime.indexOf('<Recharts.Pie');
    const block = runtime.slice(start, runtime.indexOf('labelLine={false}', start));
    expect(block).toContain('hsl(var(--app-ink))');
    expect(block).not.toMatch(/return share >= 8 \? `/);
  });

  it('draws the pie legend words in the app text colour, leaving the colour to the swatch', () => {
    const start = runtime.indexOf('<Recharts.Legend');
    const block = runtime.slice(start, runtime.indexOf('/>', start));
    expect(block).toContain('formatter=');
    expect(block).toContain('hsl(var(--app-ink))');
    // Pie is the only chart that draws a legend.
    expect(runtime.match(/<Recharts\.Legend/g)?.length).toBe(1);
  });

  it('gives attribute-table controls a text colour to go with their background', () => {
    const controls = table
      .split('\n')
      .filter((l) => /h-7 (?:min-w-0|w-full) rounded border border-border bg-surface-1/.test(l));
    expect(controls.length).toBe(2);
    for (const c of controls) expect(c).toMatch(/text-ink-1/);
  });
});
