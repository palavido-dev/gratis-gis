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
    expect(html).toContain('aria-label="Map for placing an area around a point"');
    expect(html).not.toContain('cannot be collected yet');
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

describe('an area buffer on the web form', () => {
  const bufferForm = {
    id: 'f',
    schemaVersion: 1,
    title: 'Zone',
    questions: [{ id: 'buffer', type: 'area-buffer', label: 'Zone', defaultDistanceMeters: 250, maxDistanceMeters: 2000 }],
  } as unknown as FormSchema;
  const stored = { input: { type: 'Point', coordinates: [-80, 35] }, distanceMeters: 1500, geometry: { type: 'Polygon', coordinates: [] } };

  it('reads out the distance as "about" and offers the slider', () => {
    const html = renderToString(<FormRuntime form={bufferForm} initial={{ buffer: stored }} onSubmit={async () => {}} />);
    expect(html).toContain('About 1.50 km around the point');
    expect(html).toContain('type="range"');
    expect(html).toContain('Use my location');
  });

  it('says when the saved buffer cannot be shown and keeps it', () => {
    const odd = { input: { type: 'Point', coordinates: [-80, 35] }, distanceMeters: 0 };
    const html = renderToString(<FormRuntime form={bufferForm} initial={{ buffer: odd }} onSubmit={async () => {}} />);
    expect(html).toContain("The saved area can&#x27;t be shown here");
  });

  it('says there is no point yet, and hides the slider when the distance is locked', () => {
    const open = renderToString(<FormRuntime form={bufferForm} initial={{}} onSubmit={async () => {}} />);
    expect(open).toContain('No point yet');
    const locked = {
      ...bufferForm,
      questions: [{ ...bufferForm.questions[0], lockDistance: true }],
    } as unknown as FormSchema;
    expect(renderToString(<FormRuntime form={locked} initial={{ buffer: stored }} onSubmit={async () => {}} />)).not.toContain('type="range"');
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
