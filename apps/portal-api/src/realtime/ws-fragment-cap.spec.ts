// SPDX-License-Identifier: AGPL-3.0-or-later
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

import { RealtimeGateway } from './realtime.gateway.js';
import { DrawingsCollabGateway } from './drawings-collab.gateway.js';
import { PRESENCE_WS_MAX_FRAGMENTS, PRESENCE_WS_MAX_PAYLOAD_BYTES } from './presence-frame.js';
import { DRAWINGS_WS_MAX_FRAGMENTS, DRAWINGS_WS_MAX_PAYLOAD_BYTES } from './drawings-collab-frame.js';

const OPTIONS_KEY = 'websockets:gateway_options';

describe('WebSocket fragment limit', () => {
  it('is set on both gateways, next to the frame size limit', () => {
    const presence = Reflect.getMetadata(OPTIONS_KEY, RealtimeGateway);
    const drawings = Reflect.getMetadata(OPTIONS_KEY, DrawingsCollabGateway);
    expect(presence).toEqual(
      expect.objectContaining({
        maxPayload: PRESENCE_WS_MAX_PAYLOAD_BYTES,
        maxFragments: PRESENCE_WS_MAX_FRAGMENTS,
      }),
    );
    expect(drawings).toEqual(
      expect.objectContaining({
        maxPayload: DRAWINGS_WS_MAX_PAYLOAD_BYTES,
        maxFragments: DRAWINGS_WS_MAX_FRAGMENTS,
      }),
    );
    expect(PRESENCE_WS_MAX_FRAGMENTS).toBe(64);
    expect(DRAWINGS_WS_MAX_FRAGMENTS).toBe(64);
  });

  it('closes a connection that splits one message into more fragments than the limit', async () => {
    const options = Reflect.getMetadata(OPTIONS_KEY, RealtimeGateway);
    const server = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      maxPayload: options.maxPayload,
      maxFragments: options.maxFragments,
    });
    // The refused connection reports the error on the server side; a gateway handles that too.
    server.on('connection', (socket) => socket.on('error', () => undefined));
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const ok = async (fragments: number) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}`);
      await once(client, 'open');
      const closed = once(client, 'close');
      for (let i = 0; i < fragments; i += 1) {
        client.send('x', { fin: i === fragments - 1 });
      }
      const code = await Promise.race([
        closed.then(([c]) => c as number),
        new Promise<number>((r) => setTimeout(() => r(0), 500)),
      ]);
      client.terminate();
      return code === 0;
    };
    try {
      expect(await ok(PRESENCE_WS_MAX_FRAGMENTS)).toBe(true);
      expect(await ok(PRESENCE_WS_MAX_FRAGMENTS + 1)).toBe(false);
    } finally {
      server.close();
    }
  });
});
