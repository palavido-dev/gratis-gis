// SPDX-License-Identifier: AGPL-3.0-or-later
import cases from './__fixtures__/feature-panel/inputs.json';
import expected from './__fixtures__/feature-panel/expected.json';
import {
  NEW_LAYERS_START_ON_PANEL,
  buildPanelModel,
  defaultPopupForNewLayer,
  formatLooseDate,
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
    expect(m.edited?.at).toBe('Dec 12, 2026');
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
    expect(buildPanelModel({ ...base, props: same }).edited).toEqual({ kind: 'created', at: 'May 1, 2026', by: null });
    expect(buildPanelModel({ ...base, props: { _created_at: '2026-05-01T10:00:00Z' } }).edited?.kind).toBe('created');
  });
});

describe('formatLooseDate', () => {
  it('reads month and day precision', () => {
    expect(formatLooseDate('2026-10')).toBe('Oct 2026');
    expect(formatLooseDate('2026-10-12')).toBe('Oct 12, 2026');
  });
  it('shows a midnight-UTC stored date as that day in any zone', () => {
    expect(formatLooseDate('2026-10-12T00:00:00Z', 'en', 'America/Los_Angeles')).toBe('Oct 12, 2026');
  });
  it('returns free text as typed and null for empty', () => {
    expect(formatLooseDate('Fall 2026')).toBe('Fall 2026');
    expect(formatLooseDate('  ')).toBeNull();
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
    const layer: any = {
      popup: { enabled: true, showOnHover: true, mode: 'panel', fields: [], bodyTemplate: '', ...popup },
    };
    expect(tileFieldRefs(layer)).toEqual(['acres', 'owner', 'situs']);
  });
});
