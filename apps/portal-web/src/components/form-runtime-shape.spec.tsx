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

describe('a pick-a-feature question on the web form', () => {
  const pickForm = (sourceItemId: string) =>
    ({
      id: 'f',
      schemaVersion: 1,
      title: 'Asset',
      questions: [{ id: 'asset', type: 'pick-feature', label: 'Asset', sourceItemId }],
    }) as unknown as FormSchema;

  it('says so when the question has no layer to choose from, never "cannot be collected"', () => {
    const html = renderToString(<FormRuntime form={pickForm('')} initial={{}} onSubmit={async () => {}} />);
    expect(html).toContain('no layer to choose from');
    expect(html).not.toContain('cannot be collected yet');
  });

  it('waits for the layer before it draws anything', () => {
    const html = renderToString(<FormRuntime form={pickForm('11111111-1111-4111-8111-111111111111')} initial={{}} onSubmit={async () => {}} />);
    expect(html).not.toContain('cannot be collected yet');
    expect(html).not.toContain('Search features');
  });
});

describe('a route on the web form', () => {
  const routeForm = {
    id: 'f',
    schemaVersion: 1,
    title: 'Trip',
    questions: [{ id: 'trip', type: 'route', label: 'Trip', maxWaypoints: 4 }],
  } as unknown as FormSchema;
  const stops = [[-122.4, 37.77], [-122.41, 37.78], [-122.42, 37.79]];
  const render = (value: unknown) => renderToString(<FormRuntime form={routeForm} initial={{ trip: value }} onSubmit={async () => {}} />);

  it('draws a map and no longer says it cannot be collected', () => {
    const html = render(undefined);
    expect(html).toContain('aria-label="Map for planning a route"');
    expect(html).not.toContain('cannot be collected yet');
    expect(html).toContain('No stops yet');
    expect(html).toContain('Add stop at centre');
  });

  it('numbers the stops and says the lines between them are straight until the portal draws the road', () => {
    const html = render({ waypoints: stops, profile: 'auto' });
    expect(html).toContain('Stop 1');
    expect(html).toContain('Stop 3');
    expect(html).toContain('Straight lines between the stops');
    expect(html).toContain('The road route is added after this is sent.');
    expect(html).toContain('Move stop 2 to the centre');
    expect(html).toContain('aria-label="Stops"');
    expect(html).toContain('Move stop 2 later');
  });

  it('says what the portal recorded about a saved line', () => {
    const drawn = render({ waypoints: stops, profile: 'auto', routeState: 'engine', distanceMeters: 4200, durationSec: 780, geometry: { type: 'LineString', coordinates: stops } });
    expect(drawn).toContain('Road route: 4.20 km, about 13 min');
    const pending = render({ waypoints: stops, profile: 'auto', routeState: 'pending' });
    expect(pending).toContain('Straight line for now');
    const straight = render({ waypoints: stops, profile: 'auto', routeState: 'straight' });
    expect(straight).toContain('No road route was found here');
  });

  it('keeps an answer it cannot read and says so', () => {
    expect(render({ waypoints: [], profile: 'auto' })).toContain("The saved route can&#x27;t be shown here");
  });
});

describe('a form this page cannot fill', () => {
  const plain = { schemaVersion: 1, id: 'f', title: 'T', questions: [{ id: 'a', type: 'text', label: 'A' }] } as never;
  const filtered = {
    schemaVersion: 1,
    id: 'f',
    title: 'T',
    questions: [
      { id: 's', type: 'select-one', label: 'S', choices: [{ value: 'x', label: 'X' }] },
      {
        id: 'c',
        type: 'select-one',
        label: 'C',
        choices: [{ value: 'y', label: 'Y', values: { s: 'x' } }],
        choiceFilter: { rules: [{ column: 's', source: 's' }] },
      },
    ],
  } as never;

  it('shows a plain message instead of the form when the form needs a newer engine', () => {
    const html = renderToString(<FormRuntime form={filtered} initial={{}} onSubmit={async () => {}} />);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('>C<');
    expect(html).not.toMatch(/engine/i);
  });

  it('still fills an ordinary form', () => {
    const html = renderToString(<FormRuntime form={plain} initial={{}} onSubmit={async () => {}} />);
    expect(html).not.toContain('role="alert"');
  });

  it('shows a form that has no schema version at all, but not one with an unknown version', () => {
    const noVersion = { id: 'f', title: 'T', questions: [{ id: 'a', type: 'text', label: 'A' }] } as never;
    const newerFormat = { schemaVersion: 2, id: 'f', title: 'T', questions: [{ id: 'a', type: 'text', label: 'A' }] } as never;
    expect(renderToString(<FormRuntime form={noVersion} initial={{}} onSubmit={async () => {}} />)).not.toContain('role="alert"');
    expect(renderToString(<FormRuntime form={newerFormat} initial={{}} onSubmit={async () => {}} />)).toContain('role="alert"');
  });
});
