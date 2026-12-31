// SPDX-License-Identifier: AGPL-3.0-or-later
import { exportAgoMessage, scopedExportAgoMessage } from '@gratis-gis/shared-types';

import { withEnglishText } from './export-messages-dto.js';

describe('export reports for a page that is still the old one (#958)', () => {
  const skipped = exportAgoMessage('skipUnchanged');
  const note = scopedExportAgoMessage(exportAgoMessage('notCarriedLabels'), 'Hydrants');

  it('keeps the old fields as English text and puts the messages beside them', () => {
    const out = withEnglishText({
      layers: [{ title: 'Hydrants', notes: [note] }],
      sharing: { org: 1, notes: [exportAgoMessage('sharingNeverPublic')] },
      notSent: [{ type: 'map', count: 1, reason: exportAgoMessage('notSentMaps') }],
      warnings: [exportAgoMessage('throttled')],
      blockers: [],
    });
    expect(out.layers[0]!.notes).toEqual(['Hydrants: Labels are not carried over.']);
    expect((out.layers[0] as Record<string, unknown>).notesMessages).toEqual([note]);
    expect(out.sharing.notes).toEqual([exportAgoMessage('sharingNeverPublic').text]);
    expect(out.notSent[0]!.reason).toBe('Maps were not selected to be sent.');
    expect((out.notSent[0] as Record<string, unknown>).reasonMessage).toEqual(exportAgoMessage('notSentMaps'));
    expect(out.warnings).toEqual(['ArcGIS asked us to slow down during the check.']);
    expect((out as Record<string, unknown>).warningsMessages).toHaveLength(1);
    // Nothing in the old fields is an object, so an old page can draw all of it.
    const text = JSON.stringify(out, (key, value) => (key.endsWith('Messages') || key.endsWith('Message') ? undefined : value));
    expect(text).not.toContain('"code"');
  });

  it('passes a report that holds plain sentences, and an empty list, through as it is', () => {
    const old = { skipped: [{ title: 'A', reason: 'Already sent and unchanged.' }], notes: ['Shared 1 item(s) in ArcGIS.'], blockers: [] };
    expect(withEnglishText(old)).toEqual(old);
    expect(withEnglishText(null)).toBeNull();
  });

  it('does not touch a message it meets inside a report', () => {
    expect(withEnglishText({ skipped: [{ reason: skipped }] }).skipped[0]).toEqual({ reason: skipped.text, reasonMessage: skipped });
  });
});
