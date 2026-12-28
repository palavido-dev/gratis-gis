// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FormSchema } from '@gratis-gis/form-schema';
import { renderToString } from 'react-dom/server';

import { FormRuntime } from './form-runtime';

const form = {
  id: 'f',
  schemaVersion: 1,
  title: 'Walk',
  questions: [
    { id: 'path', type: 'geotrace', label: 'Path walked' },
    { id: 'area', type: 'geoshape', label: 'Area covered' },
    { id: 'buffer', type: 'area-buffer', label: 'Zone' },
  ],
} as unknown as FormSchema;

const line = { type: 'LineString', coordinates: [[0, 0], [0, 0.1]] };
const poly = { type: 'Polygon', coordinates: [[[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]]] };

describe('path and area questions on the web form', () => {
  const html = renderToString(
    <FormRuntime form={form} initial={{ path: line, area: poly }} onSubmit={async () => {}} />,
  );

  it('draw a map to answer on, no longer the "cannot be collected yet" note', () => {
    expect(html).toContain('aria-label="Map for drawing a path"');
    expect(html).toContain('aria-label="Map for drawing an area"');
    // One note is left, for the area buffer.
    expect(html.match(/cannot be collected yet/g)).toHaveLength(1);
  });

  it('read out the points and the size of a stored answer', () => {
    expect(html).toContain('2 points');
    expect(html).toContain('11.12 km');
    expect(html).toContain('4 points');
  });

  it('offer location, undo and clear', () => {
    expect(html).toContain('Add my location');
    expect(html).toContain('Undo last point');
    expect(html).toContain('Clear');
  });
});

describe('a form with nothing drawn yet', () => {
  it('says so and what is still needed', () => {
    const html = renderToString(
      <FormRuntime form={form} initial={{ path: { type: 'LineString', coordinates: [[1, 2]] } }} onSubmit={async () => {}} />,
    );
    expect(html).toContain('Add at least 2 points');
    expect(html).toContain('No points yet');
  });
});
