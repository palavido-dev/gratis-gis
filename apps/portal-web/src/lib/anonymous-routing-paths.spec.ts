// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { anonymousRoutingGet, anonymousRoutingPost } from './anonymous-routing-paths';

describe('travel time paths open to signed-out visitors', () => {
  it('lets the status check and the isochrone through, and nothing near them', () => {
    expect(anonymousRoutingGet('routing/status')).toBe('routing/status');
    expect(anonymousRoutingGet('routing/isochrone')).toBeNull();
    expect(anonymousRoutingGet('routing/status/extra')).toBeNull();
    expect(anonymousRoutingGet('admin/routing')).toBeNull();
    expect(anonymousRoutingPost('routing/isochrone')).toBe(true);
    expect(anonymousRoutingPost('routing/status')).toBe(false);
    expect(anonymousRoutingPost('admin/routing/build')).toBe(false);
  });

  it('is what the proxy actually consults, for both methods', () => {
    const src = readFileSync(join(process.cwd(), 'src/app/api/portal/[...path]/route.ts'), 'utf8');
    expect(src).toMatch(/anonymousRoutingGet\(suffix\)/);
    expect(src).toMatch(/anonymousRoutingPost\(suffix\)/);
  });
});
