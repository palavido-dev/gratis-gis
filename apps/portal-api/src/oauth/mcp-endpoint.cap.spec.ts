// SPDX-License-Identifier: AGPL-3.0-or-later
import { capForRequest } from './mcp-endpoint.service.js';

describe('which credential a loopback call carries', () => {
  it('uses a read credential for every route except the create door, POST included', () => {
    // isochrone and whats_here are public POSTs: a read-only connection must keep them
    expect(capForRequest('http://127.0.0.1:4000/api/routing/isochrone', 'POST', false)).toBe('read');
    expect(capForRequest('http://127.0.0.1:4000/api/areas-of-interest', 'POST', false)).toBe('read');
    expect(capForRequest('http://127.0.0.1:4000/api/items?type=map', 'GET', true)).toBe('read');
    expect(capForRequest('http://127.0.0.1:4000/api/items/x', undefined, false)).toBe('read');
  });
  it('uses a create credential only for the create door, as POST, on a connection that may create', () => {
    expect(capForRequest('http://127.0.0.1:4000/api/assistant-create/layers/osm', 'POST', true)).toBe('create');
    expect(() => capForRequest('http://127.0.0.1:4000/api/assistant-create/layers/osm', 'POST', false)).toThrow(/not allowed/);
    expect(() => capForRequest('http://127.0.0.1:4000/api/assistant-create/layers/osm', 'GET', true)).toThrow(/only takes POST/);
  });
  it('uses an edit credential only for the edit door, as POST, on a connection that may edit', () => {
    const door = 'http://127.0.0.1:4000/api/assistant-edit-door/plan';
    expect(capForRequest(door, 'POST', false, true)).toBe('edit');
    expect(() => capForRequest(door, 'POST', true, false)).toThrow(/not allowed/);
    expect(() => capForRequest(door, 'GET', false, true)).toThrow(/only takes POST/);
    // the portal's own approve, cancel and undo routes are never the door
    expect(capForRequest('http://127.0.0.1:4000/api/assistant-edit/batches/x/approve', 'POST', true, true)).toBe('read');
    expect(() => capForRequest('http://127.0.0.1:4000/api/assistant-create/layers/osm', 'POST', false, true)).toThrow(/not allowed/);
  });
  it('does not take a lookalike path or a traversal for the door', () => {
    expect(capForRequest('http://127.0.0.1:4000/api/assistant-created/x', 'POST', true)).toBe('read');
    // a traversal is normalized to the door, which a read-only connection cannot use
    expect(() => capForRequest('http://127.0.0.1:4000/api/items/../assistant-create/layers/osm', 'POST', false)).toThrow();
    expect(capForRequest('http://127.0.0.1:4000/API/assistant-create/layers/osm', 'POST', true)).toBe('read');
  });
});
