// SPDX-License-Identifier: AGPL-3.0-or-later
import { renderToStaticMarkup } from 'react-dom/server';
import { UseDeviceZone, browserTimeZone, knownTimeZones } from './device-zone';

const label = (zone: string) => `Use ${zone}`;
const draw = (deviceZone: string | null, current: string) =>
  renderToStaticMarkup(<UseDeviceZone deviceZone={deviceZone} current={current} onUse={() => {}} label={label} />);

describe('UseDeviceZone', () => {
  it('draws nothing until the browser zone is known, so the server page and the first browser page match', () => {
    expect(draw(null, '')).toBe('');
    expect(draw(null, 'America/Denver')).toBe('');
  });

  it('offers the browser zone when the field is empty, as it is after a zone was changed and then cleared', () => {
    expect(draw('America/Los_Angeles', '')).toContain('Use America/Los_Angeles');
  });

  it('offers it when a different zone is typed, and not when the same one is', () => {
    expect(draw('America/Los_Angeles', 'America/Denver')).toContain('Use America/Los_Angeles');
    expect(draw('America/Los_Angeles', 'America/Los_Angeles')).toBe('');
  });
});

describe('browser zone helpers', () => {
  it('give a zone and a list, or nothing, and never throw', () => {
    expect(typeof (browserTimeZone() ?? '')).toBe('string');
    expect(Array.isArray(knownTimeZones())).toBe(true);
  });
});
