// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Not a test. Serves the portal in the shape an install that routes by
// address has, for the browser journeys in e2e/hosts: the real API
// against a real database (the isolation harness, two seeded
// organizations and a guest), the built web app, and a small proxy in
// front that names the address the way the real proxy does.
//
// It only runs when E2E_HOSTS_SERVE=1 (Playwright starts it), and
// otherwise skips, so an ordinary jest run never starts a server.
//
//   browser -> proxy :3100 (sets X-Forwarded-Host) -> next start :3101
//                                                   -> API (random port)
//
// The fixtures (ids, tokens) are written as JSON to E2E_HOSTS_FIXTURES.
// Stop it with SIGTERM or by writing the stop file next to the fixtures.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { dirname, join } from 'node:path';

import { StorageService } from '../../storage/storage.service.js';
import { memoryS3Of } from '../memory-s3.js';
import { api, tokenFor } from './seed.js';
import { LAYER_ID } from './seed.js';
import { startSuite, stopSuite, type SuiteState } from './suite.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const SERVE = process.env.E2E_HOSTS_SERVE === '1';
const d = TEST_URL && SERVE ? describe : describe.skip;

const PROXY_PORT = Number(process.env.E2E_HOSTS_PORT ?? 3100);
const WEB_PORT = PROXY_PORT + 1;
const BASE_DOMAIN = `cloud.test:${PROXY_PORT}`;
const FIXTURES =
  process.env.E2E_HOSTS_FIXTURES ?? join(__dirname, '../../../../../e2e/hosts/.run/fixtures.json');
const SESSION_SECRET = 'e2e-hosts-session-secret-not-for-production';

jest.setTimeout(24 * 60 * 60 * 1000);

type Who = { id: string; email: string; token: string };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Forward to the web server, naming the address the browser used. */
function startProxy(webReady: () => boolean, apiUrl: () => string): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.url === '/__e2e/ready') {
      res.statusCode = webReady() ? 200 : 503;
      res.end(webReady() ? 'ready' : 'starting');
      return;
    }
    const headers = { ...req.headers, 'x-forwarded-host': req.headers.host ?? '' };
    // The real proxy sends the custom-address sign-in hand-off straight to
    // the API (infra/Caddyfile.tenants); everything else goes to the web app.
    const toApi = (req.url ?? '').startsWith('/api/custom-signin/');
    const target = toApi ? new URL(apiUrl()) : null;
    const up = httpRequest(
      {
        host: '127.0.0.1',
        port: target ? Number(target.port) : WEB_PORT,
        method: req.method,
        path: req.url,
        headers,
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on('error', () => {
      res.statusCode = 502;
      res.end('web server unreachable');
    });
    req.pipe(up);
  });
  return new Promise((resolve) => server.listen(PROXY_PORT, '127.0.0.1', () => resolve(server)));
}

async function waitForWeb(): Promise<void> {
  for (let i = 0; i < 120; i++) {
    // Not `fetch`: the harness limits it to the API's own address.
    const status = await new Promise<number>((resolve) => {
      const q = httpRequest({ host: '127.0.0.1', port: WEB_PORT, path: '/robots.txt' }, (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      });
      q.on('error', () => resolve(0));
      q.end();
    });
    if (status > 0 && status < 500) return;
    await sleep(500);
  }
  throw new Error('the web server did not start');
}

d('serve the hosted shape for the browser journeys', () => {
  let state: SuiteState;
  let web: ChildProcess | undefined;
  let proxy: Server | undefined;
  let ready = false;

  afterAll(async () => {
    web?.kill('SIGTERM');
    proxy?.close();
    if (state) await stopSuite(state, TEST_URL!, 'multi', { hosts: true });
  });

  it('serves until it is stopped', async () => {
    state = await startSuite('multi', TEST_URL!, {
      hosts: true,
      baseDomain: BASE_DOMAIN,
      tenantScheme: 'http',
    });
    const A = state.fx.A;
    const B = state.fx.B;
    const admin = A.users.admin;
    const call = (who: { token: string }, method: string, path: string, body?: unknown) =>
      api(state.app.baseUrl, who, method, path, body);
    const must = <T>(r: { status: number; body: unknown; text: string }, what: string): T => {
      if (r.status >= 300) throw new Error(`${what}: ${r.status} ${r.text.slice(0, 200)}`);
      return r.body as T;
    };

    // The guest: a member row with the guest role, as an invite would make.
    const subject = randomUUID();
    const guestRow = randomUUID();
    await state.pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role, subject)
       VALUES ($1, $2, 'outside-guest', 'outside-guest@example.test', 'Outside Guest', 'guest', $3)`,
      [guestRow, A.orgId, subject],
    );
    const guest: Who & { rowId: string } = {
      id: subject,
      rowId: guestRow,
      email: 'outside-guest@example.test',
      token: tokenFor(
        {
          id: subject,
          username: 'outside-guest',
          email: 'outside-guest@example.test',
          role: 'viewer',
          orgKey: 'A',
        },
        A.slug,
      ),
    };
    // A person who belongs to B only (a different login), to see A's address as a stranger.
    const share = async (item: string, permission: string): Promise<void> => {
      await state.pool.query(
        `INSERT INTO item_share (item_id, principal_type, principal_id, permission) VALUES ($1, 'user', $2, $3::"SharePermission")`,
        [item, guestRow, permission],
      );
    };

    // Items for the guest journey. The seeded private layer and map are
    // shared with the guest to view; the org-wide ones are left alone.
    const viewLayer = A.items['data_layer:private']!;
    const viewMap = A.items['map:private']!;
    await share(viewLayer, 'view');
    await share(viewMap, 'view');

    // A map whose second layer the guest cannot read.
    const mixedMap = must<{ id: string }>(
      await call(admin, 'POST', '/api/items', {
        type: 'map',
        title: 'Mixed map',
        access: 'private',
        data: {
          layers: [
            {
              id: 'l1',
              name: 'Sites',
              visible: true,
              source: { kind: 'data-layer', itemId: viewLayer, layerKey: LAYER_ID },
            },
            {
              id: 'l2',
              name: 'Org only',
              visible: true,
              source: {
                kind: 'data-layer',
                itemId: A.items['data_layer:org']!,
                layerKey: LAYER_ID,
              },
            },
          ],
        },
      }),
      'mixed map',
    ).id;
    await share(mixedMap, 'view');

    const newLayer = async (title: string): Promise<{ id: string; featureId: string }> => {
      const created = must<{ id: string }>(
        await call(admin, 'POST', '/api/items', {
          type: 'data_layer',
          title,
          access: 'private',
          data: {
            version: 3,
            layers: [
              {
                id: LAYER_ID,
                name: 'Sites',
                geometryType: 'point',
                fields: [
                  { name: 'status', type: 'string', label: 'Status', nullable: true },
                  { name: 'note', type: 'string', label: 'Note', nullable: true },
                ],
              },
            ],
          },
        }),
        title,
      );
      const feats = must<unknown>(
        await call(admin, 'POST', `/api/items/${created.id}/layers/${LAYER_ID}/features`, {
          features: [
            {
              geometry: { type: 'Point', coordinates: [-78.87, 38.45] },
              properties: { status: 'open', note: 'start' },
            },
          ],
        }),
        `${title} features`,
      );
      const rawId = (feats as { globalIds?: string[] }).globalIds?.[0];
      // Only an id of the expected shape goes on into the fixtures file.
      const featureId =
        typeof rawId === 'string' && /^[0-9a-f-]{36}$/.test(rawId) ? rawId : undefined;
      if (!featureId) throw new Error(`no feature id in ${JSON.stringify(feats).slice(0, 200)}`);
      return { id: created.id, featureId };
    };
    const editLayer = await newLayer('Guest edit layer');
    await share(editLayer.id, 'edit');
    const downloadLayer = await newLayer('Guest download layer');
    await share(downloadLayer.id, 'download');

    // An attachment on the download layer's feature. Its bytes are in the in-memory store.
    const attKey = randomUUID();
    const storage = state.app.app.get(StorageService);
    memoryS3Of(storage).put(`feature-attachment/${attKey}`, 'hello', 'text/plain');
    const attachmentId = (
      await state.pool.query<{ id: string }>(
        `INSERT INTO feature_attachment (item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_by)
         VALUES ($1, $2, $3, 'photo.txt', 'text/plain', 5, $4, $5, $6) RETURNING id`,
        [
          downloadLayer.id,
          LAYER_ID,
          downloadLayer.featureId,
          `feature-attachment/${attKey}`,
          `/api/portal/storage/private/feature-attachment/${attKey}`,
          admin.id,
        ],
      )
    ).rows[0]!.id;
    await state.pool.query(
      `INSERT INTO storage_object (key, org_id, kind, bytes, item_id) VALUES ($1, $2, 'feature-attachment', 5, $3)`,
      [`feature-attachment/${attKey}`, A.orgId, downloadLayer.id],
    );

    const who = (u: { id: string; email: string; token: string }): Who => ({
      id: u.id,
      email: u.email,
      token: u.token,
    });
    const fixtures = {
      baseDomain: BASE_DOMAIN,
      port: PROXY_PORT,
      slugA: A.slug,
      slugB: B.slug,
      // The verified custom address the seed gives each org (seed.ts).
      customHostA: `maps-${A.slug}.example.org`,
      users: {
        A: {
          admin: who(A.users.admin),
          contributor: who(A.users.contributor),
          viewer: who(A.users.viewer),
        },
        B: {
          admin: who(B.users.admin),
          contributor: who(B.users.contributor),
          viewer: who(B.users.viewer),
        },
      },
      guest,
      sessionSecret: SESSION_SECRET,
      items: {
        ...A.items,
        viewLayer,
        viewMap,
        mixedMap,
        editLayer: editLayer.id,
        downloadLayer: downloadLayer.id,
      },
      features: {
        view: A.featureIds[0],
        edit: editLayer.featureId,
        download: downloadLayer.featureId,
        org: undefined,
      },
      attachmentId,
      viewAttachmentId: A.attachmentId,
      threadId: A.threadId,
      layerId: LAYER_ID,
    };

    // The web app, built once (pnpm --filter @gratis-gis/portal-web build).
    const webDir = join(__dirname, '../../../../portal-web');
    web = spawn(
      'pnpm',
      ['exec', 'next', 'start', '--port', String(WEB_PORT), '--hostname', '127.0.0.1'],
      {
        cwd: webDir,
        stdio: 'inherit',
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORTAL_API_URL: state.app.baseUrl,
          GRATIS_TENANCY: 'multi',
          CLOUD_BASE_DOMAIN: BASE_DOMAIN,
          OPERATOR_TENANT_SCHEME: 'http',
          NEXTAUTH_SECRET: SESSION_SECRET,
          KEYCLOAK_URL: 'http://isolation.test',
          KEYCLOAK_REALM: 'gratis-gis',
          NEXT_TELEMETRY_DISABLED: '1',
        },
      },
    );
    proxy = await startProxy(
      () => ready,
      () => state.app.baseUrl,
    );
    await waitForWeb();

    mkdirSync(dirname(FIXTURES), { recursive: true });
    const stopFile = join(dirname(FIXTURES), 'stop');
    rmSync(stopFile, { force: true });
    writeFileSync(FIXTURES, JSON.stringify(fixtures, null, 2));
    ready = true;
    // eslint-disable-next-line no-console
    console.log(`hosts e2e ready on http://*.${BASE_DOMAIN}; fixtures at ${FIXTURES}`);

    await new Promise<void>((resolve) => {
      process.once('SIGTERM', () => resolve());
      process.once('SIGINT', () => resolve());
      const t = setInterval(() => {
        if (existsSync(stopFile)) {
          clearInterval(t);
          resolve();
        }
      }, 1000);
    });
  });
});
