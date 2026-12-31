// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, Logger, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { ProviderEnforcementService } from '../auth/provider-enforce.service.js';
import {
  runInTenantContext,
  tenantContextForCaller,
} from '../common/tenant-context.js';
import { addressMatchesOrg, addressMatchesOrgAsync } from '../common/tenant-host.js';
import { addressAnswersFor, HostOrgResolver } from '../common/host-context.middleware.js';
import { websocketOriginOk } from './ws-origin.js';
import {
  PRESENCE_WS_MAX_FRAGMENTS,
  PRESENCE_WS_MAX_PAYLOAD_BYTES,
  isPresenceFrameWithinBudget,
} from './presence-frame.js';
import {
  RealtimeService,
  type PresenceMember,
} from './realtime.service.js';

interface SocketState {
  mapId: string;
  user: AuthUser;
  /** Opened by a person signed in with a provider token: held to the sign-in age, not a key's longer window. */
  person: boolean;
  /** Opened by a password session: held to the same rule as a password request. */
  viaPassword: boolean;
  connectionId: string;
  unsubscribe: () => void;
  /** Times of recent frames, for the per-connection rate cap. */
  frameTimes: number[];
}

/**
 * Frames one connection may send per second. The web client sends
 * cursor frames at 4 Hz; anything far above that is dropped rather
 * than costing a database read each.
 */
export const PRESENCE_MAX_FRAMES_PER_SEC = 20;

/**
 * Presence Phase 1.5 WebSocket transport (#156).
 *
 * Clients mint a short-lived ticket over the authenticated HTTP BFF,
 * then open `wss://<host>/api/realtime/ws?mapId=&ticket=` directly
 * against portal-api (Caddy already upgrades /api/*). JWT never
 * appears on the WS URL.
 *
 * Wire protocol (JSON text frames):
 *   client -> server: { type: 'cursor', cursor: {lng,lat}|null }
 *                     { type: 'heartbeat' }
 *                     { type: 'leave' }
 *   server -> client: { type: 'roster', members: PresenceMember[] }
 *                     { type: 'error', message: string }
 *
 * `maxPayload` caps a single inbound frame at 64 KiB (SEC-ws-frame-cap);
 * the `ws` library default is 100 MiB.
 */
@WebSocketGateway({
  path: '/api/realtime/ws',
  maxPayload: PRESENCE_WS_MAX_PAYLOAD_BYTES,
  maxFragments: PRESENCE_WS_MAX_FRAGMENTS,
})
export class RealtimeGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  private readonly log = new Logger(RealtimeGateway.name);
  private readonly state = new WeakMap<WebSocket, SocketState>();

  constructor(
    private readonly realtime: RealtimeService,
    @Optional() private readonly hosts?: HostOrgResolver,
    @Optional() private readonly providerEnforce?: ProviderEnforcementService,
  ) {}

  /** True when the connection was made to the address of the ticket's org, its own or a verified custom one. */
  private async addressOk(req: IncomingMessage | undefined, orgSlug: string): Promise<boolean> {
    if (!this.hosts) return addressMatchesOrg(req, orgSlug);
    const hosts = this.hosts;
    return addressMatchesOrgAsync(req, orgSlug, (h) => hosts.resolveCustom(h), addressAnswersFor);
  }


  async handleConnection(client: WebSocket, ...args: unknown[]): Promise<void> {
    const req = args[0] as IncomingMessage | undefined;
    if (!websocketOriginOk(req)) {
      this.close(client, 'Unauthorized');
      return;
    }
    const url = new URL(req?.url ?? '/', 'http://localhost');
    const mapId = url.searchParams.get('mapId') ?? '';
    const ticket = url.searchParams.get('ticket') ?? '';
    if (!mapId || !ticket) {
      this.close(client, 'Missing mapId or ticket');
      return;
    }
    let user: AuthUser;
    let connectionId: string;
    let person = false;
    let viaPassword = false;
    try {
      const consumed = await this.realtime.consumeTicket(ticket, mapId);
      user = consumed.user;
      connectionId = consumed.connectionId;
      person = consumed.person;
      viaPassword = consumed.viaPassword;
      if (!(await this.addressOk(req, user.orgSlug))) throw new Error('Unauthorized');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unauthorized';
      this.close(client, message);
      return;
    }

    const unsubscribe = this.realtime.subscribe(
      mapId,
      (members) => {
        this.send(client, { type: 'roster', members });
      },
      user.orgId,
    );
    this.state.set(client, {
      mapId,
      user,
      person,
      viaPassword,
      connectionId,
      unsubscribe,
      frameTimes: [],
    });

    // Frames arrive on the raw socket, outside Nest's interceptors, so
    // each one sets the tenant context for the user who opened it.
    const tenant = tenantContextForCaller(user);
    client.on('message', (raw) => {
      runInTenantContext(tenant, () => {
        void this.onMessage(client, raw);
      });
    });

    try {
      const roster = await runInTenantContext(tenant, () =>
        this.realtime.heartbeat(user, mapId, {
          connectionId,
        }),
      );
      this.send(client, { type: 'roster', members: roster.members });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Join failed';
      this.close(client, message);
    }
  }

  handleDisconnect(client: WebSocket): void {
    const st = this.state.get(client);
    if (!st) return;
    st.unsubscribe();
    void runInTenantContext(tenantContextForCaller(st.user), () =>
      this.realtime.leave(st.user, st.mapId, st.connectionId),
    ).catch((err) => {
      this.log.warn(
        `leave on disconnect failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    this.state.delete(client);
  }

  private async onMessage(client: WebSocket, raw: unknown): Promise<void> {
    const st = this.state.get(client);
    if (!st) return;
    const now = Date.now();
    st.frameTimes = st.frameTimes.filter((t) => now - t < 1000);
    if (st.frameTimes.length >= PRESENCE_MAX_FRAMES_PER_SEC) return;
    st.frameTimes.push(now);
    // Defense in depth alongside gateway maxPayload (SEC-ws-frame-cap).
    if (!isPresenceFrameWithinBudget(raw)) {
      this.close(client, 'Frame too large');
      return;
    }
    let msg: { type?: string; cursor?: { lng: number; lat: number } | null };
    try {
      const text =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString('utf8')
              : '';
      msg = JSON.parse(text) as typeof msg;
    } catch {
      this.send(client, { type: 'error', message: 'Invalid JSON' });
      return;
    }
    try {
      if (msg.type === 'leave') {
        await this.realtime.leave(st.user, st.mapId, st.connectionId);
        st.unsubscribe();
        this.state.delete(client);
        try {
          client.close();
        } catch {
          /* already closed */
        }
        return;
      }
      if (msg.type === 'cursor' || msg.type === 'heartbeat') {
        const input: {
          connectionId: string;
          cursor?: { lng: number; lat: number } | null;
        } = { connectionId: st.connectionId };
        if (msg.type === 'cursor') {
          input.cursor = msg.cursor ?? null;
        }
        // The socket was signed in once; if the provider check now says this person must sign in again, close it.
        await this.providerEnforce?.enforceOwner({ userId: st.user.id, orgId: st.user.orgId, person: st.person, viaPassword: st.viaPassword });
        const roster = await this.realtime.heartbeat(
          st.user,
          st.mapId,
          input,
        );
        // heartbeat already notifies subscribers; still ack the sender
        // in case they are the only member (subscribe fire is enough).
        void roster;
        return;
      }
      this.send(client, { type: 'error', message: `Unknown type: ${msg.type}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Request failed';
      // The socket was authorized once, at connect. A heartbeat that
      // fails the read check means access was revoked (or the map was
      // trashed) since then: stop pushing the roster and close.
      if (err instanceof ForbiddenException || err instanceof NotFoundException || err instanceof UnauthorizedException) {
        st.unsubscribe();
        this.state.delete(client);
        void this.realtime.leave(st.user, st.mapId, st.connectionId).catch(() => undefined);
        this.close(client, message);
        return;
      }
      this.send(client, { type: 'error', message });
    }
  }

  private send(
    client: WebSocket,
    payload:
      | { type: 'roster'; members: PresenceMember[] }
      | { type: 'error'; message: string },
  ): void {
    if (client.readyState !== 1 /* WebSocket.OPEN */) return;
    try {
      client.send(JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  }

  private close(client: WebSocket, message: string): void {
    this.send(client, { type: 'error', message });
    try {
      client.close();
    } catch {
      /* ignore */
    }
  }
}
