// SPDX-License-Identifier: AGPL-3.0-or-later
import cases from './__fixtures__/feature-panel/inputs.json';
import expected from './__fixtures__/feature-panel/expected.json';
import {
  NEW_LAYERS_START_ON_PANEL,
  buildPanelModel,
  defaultPopupForNewLayer,
  parseLooseDate,
  roundHalfAway,
  panelFieldRefs,
  type BuildPanelInput,
} from './feature-panel';
import { withMapLayerDefaults, DEFAULT_LAYER_POPUP } from './map';
import { tileFieldRefs } from './tile-settings';

/**
 * The shared cases. The Android and iPhone apps run the same inputs.json
 * and compare against the same expected.json, so a change to the function
 * that is not matched on every platform fails somewhere.
 */
describe('buildPanelModel shared cases', () => {
  it('has one expected result per case', () => expect(expected).toHaveLength(cases.length));
  cases.forEach((c: any, i: number) => {
    it(c.name, () => {
      const names: Record<string, string> = c.userNames ?? {};
      const input = { ...c.input, userName: (id: string) => names[id] } as BuildPanelInput;
      expect(buildPanelModel(input)).toEqual((expected as any)[i]);
    });
  });
});

describe('source and date rules', () => {
  const base: BuildPanelInput = {
    popup: { titleTemplate: '', panel: { keyFacts: [], tabs: [] } },
    fields: [],
    props: { _edited_at: '2026-12-12T20:15:00Z' },
    layerTitle: 'L',
    timeZone: 'UTC',
  };
  it('never shows the edit time as the source date', () => {
    const m = buildPanelModel(base);
    expect(m.source).toBeNull();
    expect(m.edited?.at).toEqual({ precision: 'day', value: '2026-12-12' });
    expect(m.edited?.kind).toBe('edited');
  });
  it('leaves out who edited when no name is known, rather than an id', () => {
    const m = buildPanelModel({ ...base, props: { _edited_at: '2026-12-12T20:15:00Z', _edited_by: 'u-1' } });
    expect(m.edited?.by).toBeNull();
  });
});

describe('created versus edited', () => {
  const base: BuildPanelInput = {
    popup: { titleTemplate: '', panel: { keyFacts: [], tabs: [] } },
    fields: [],
    props: {},
    layerTitle: 'L',
    timeZone: 'UTC',
  };
  it('calls a record that was only created "created", not "edited"', () => {
    const same = { _created_at: '2026-05-01T10:00:00Z', _edited_at: '2026-05-01T10:00:00Z', _created_by: 'u', _edited_by: 'u' };
    expect(buildPanelModel({ ...base, props: same }).edited).toEqual({ kind: 'created', at: { precision: 'day', value: '2026-05-01' }, by: null });
    expect(buildPanelModel({ ...base, props: { _created_at: '2026-05-01T10:00:00Z' } }).edited?.kind).toBe('created');
  });
});

describe('parseLooseDate', () => {
  it('reads month and day precision', () => {
    expect(parseLooseDate('2026-10', 'UTC')).toEqual({ precision: 'month', value: '2026-10' });
    expect(parseLooseDate('2026-10-12', 'UTC')).toEqual({ precision: 'day', value: '2026-10-12' });
  });
  it('shows a midnight-UTC stored date as that day in any zone', () => {
    expect(parseLooseDate('2026-10-12T00:00:00Z', 'America/Los_Angeles')).toEqual({ precision: 'day', value: '2026-10-12' });
  });
  it('turns a moment into the day in the given zone', () => {
    expect(parseLooseDate('2026-10-13T03:30:00Z', 'America/Los_Angeles')?.value).toBe('2026-10-12');
    expect(parseLooseDate('2026-10-13T03:30:00Z', 'UTC')?.value).toBe('2026-10-13');
  });
  it('reads a time with no offset as UTC', () => {
    expect(parseLooseDate('2026-10-12T23:30', 'Pacific/Auckland')?.value).toBe('2026-10-12');
  });
  it('returns free text as typed, and null for empty', () => {
    expect(parseLooseDate('Fall 2026', 'UTC')).toEqual({ precision: 'text', value: 'Fall 2026' });
    expect(parseLooseDate('2026-13-45', 'UTC')).toEqual({ precision: 'text', value: '2026-13-45' });
    expect(parseLooseDate('  ', 'UTC')).toBeNull();
  });
});

describe('time zone is required', () => {
  it('refuses to build without one', () => {
    const input = { popup: { titleTemplate: '', panel: { keyFacts: [], tabs: [] } }, fields: [], props: {}, layerTitle: 'L' } as unknown as BuildPanelInput;
    expect(() => buildPanelModel(input)).toThrow('timeZone');
  });
});

describe('rounding', () => {
  it('rounds half away from zero', () => {
    expect(roundHalfAway(2.5, 0)).toBe(3);
    expect(roundHalfAway(-2.5, 0)).toBe(-3);
    expect(roundHalfAway(0.125, 2)).toBe(0.13);
    expect(roundHalfAway(1.005, 2)).toBe(1.01);
  });
});

describe('defaults', () => {
  it('keeps every existing layer on its own popup', () => {
    expect(DEFAULT_LAYER_POPUP.mode).toBe('all');
    expect((withMapLayerDefaults({ id: 'a' }) as any).popup.mode).toBe('all');
    const saved = { mode: 'picked', fields: ['a'], titleTemplate: '', bodyTemplate: '', enabled: true };
    expect((withMapLayerDefaults({ id: 'a', popup: saved }) as any).popup).toEqual(saved);
  });
  it('new layers follow the single switch', () => {
    expect(defaultPopupForNewLayer().mode).toBe(NEW_LAYERS_START_ON_PANEL ? 'panel' : 'all');
  });
  it('lists the fields the hover preview must carry', () => {
    const popup = {
      titleTemplate: '{{situs}}',
      panel: { subtitleTemplate: '{{owner | upper}}', keyFacts: [{ field: 'acres' }], tabs: [] },
    };
    expect(panelFieldRefs(popup).sort()).toEqual(['acres', 'owner', 'situs']);
    expect(panelFieldRefs({ titleTemplate: '{{_edited_by}}', panel: { keyFacts: [{ field: '_created_by' }], tabs: [] } })).toEqual([]);
    const layer: any = {
      popup: { enabled: true, showOnHover: true, mode: 'panel', fields: [], bodyTemplate: '', ...popup },
    };
    expect(tileFieldRefs(layer)).toEqual(['acres', 'owner', 'situs']);
  });
});

describe('templates and numbers stay fast on hostile text', () => {
  const fields = [{ name: 'a', type: 'string', label: 'A', nullable: true }] as BuildPanelInput['fields'];
  const build = (subtitleTemplate: string, props: Record<string, unknown>, keyField = 'a') =>
    buildPanelModel({
      popup: { enabled: true, mode: 'panel', fields: [], titleTemplate: subtitleTemplate, bodyTemplate: '', panel: { subtitleTemplate, keyFacts: [{ field: keyField }], tabs: [] } },
      fields,
      props,
      layerTitle: 'L',
      locale: 'en',
      timeZone: 'UTC',
    } as BuildPanelInput);

  it('reads a very long run of open braces in linear time', () => {
    const t = '{{'.repeat(60000) + '!|'.repeat(60000);
    const start = Date.now();
    const m = build(t, { a: 'x' });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(m.subtitle).toBe(t);
    const start2 = Date.now();
    build('{{ ' + ' '.repeat(100000) + 'a', { a: 'x' });
    build('{{a|'.repeat(50000), { a: 'x' });
    expect(Date.now() - start2).toBeLessThan(1000);
  });

  it('handles a template of many empty fields in linear time', () => {
    const start = Date.now();
    build('{{a}}'.repeat(50000) + ' x', { a: '' });
    build('{{a}} - '.repeat(50000), { a: '' });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('reads a very long digit string in linear time', () => {
    const start = Date.now();
    build('{{a}}', { a: '0'.repeat(200000) + 'x' });
    build('{{a}}', { a: '0'.repeat(200000) });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('still finds placeholders with spaces and a formatter', () => {
    expect(build('{{ a | upper }}!', { a: 'hi' }).subtitle).toBe('hi!');
  });
});
