// SPDX-License-Identifier: AGPL-3.0-or-later
import { NestFactory } from '@nestjs/core';
import { OAUTH_WELL_KNOWN_PATHS } from './oauth/well-known.js';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module.js';
import { corsOptionsFor, parseAllowedOrigins, parsePublicCorsOrigins } from './common/cors.js';
import { requestIdMiddleware } from './common/public-error.js';
import { requestAbortMiddleware } from './common/keyed-gate.js';
import { requestLogEnabled, requestLogMiddleware } from './common/request-log.js';
import { scriptNetGuard } from './common/script-net-guard.js';
import {
  bodyReadDeadline,
  configureBodyParsers,
  rejectRepeatedQueryKeys,
} from './common/body-limits.js';
import { installMetrics } from './metrics/install-metrics.js';
import { writeStartupStatus } from './startup-status.js';
import { logTenancyMode } from './common/tenancy.js';
import { checkOperatorOrgConfig } from './backup/operator-org.js';
import { checkFieldPolicy } from './field-apps/field-policy.js';
import { checkTenantScheme } from './operator/operator-config.js';
import { checkEsriSigningSecret } from './auth/esri-signing-secret.js';
import { normalizeForwardedFor, trustProxySetting, trustedProxyHops } from './common/client-address.js';

// Process-level safety net (#117). Node >= 16 exits the process on an
// uncaughtException OR an unhandledRejection by default; in prod that
// has manifested as both portal-api replicas crash-looping when a
// guard / strategy throws synchronously outside the normal Nest
// exception filter. Log + continue so a single bad request can never
// take the whole worker down. This intentionally does NOT call
// process.exit: Nest's exception filter already handles request-scope
// errors, and anything that escapes to here is already past the point
// where the response could be salvaged for THAT request, but the
// process state is still recoverable for everyone else.
const processLogger = new Logger('Process');
process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  processLogger.error(`Unhandled promise rejection (kept worker alive): ${detail}`);
});
process.on('uncaughtException', (err) => {
  processLogger.error(`Uncaught exception (kept worker alive): ${err.stack ?? err.message}`);
});

async function bootstrap() {
  logTenancyMode(processLogger);
  checkOperatorOrgConfig(processLogger);
  checkFieldPolicy(processLogger);
  const scheme = checkTenantScheme();
  if (scheme.warning) processLogger.warn(scheme.warning);
  if (!scheme.ok) throw new Error(scheme.error);
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // After create, so a dev .env file has been read, and before listen,
  // so a refusal is a clean "Startup failed" exit. Only this process
  // mints and checks ArcGIS Pro tokens; the workers build the same
  // auth module but never serve a request, so they do not check.
  checkEsriSigningSecret(processLogger);
  // Flush in-memory work (bbox windows, in-flight jobs) on SIGTERM
  // instead of dropping it when a deploy stops the container.
  app.enableShutdownHooks();
  // Every response carries an id the UI can show when a call fails,
  // including errors written later by the exception filter. A safe
  // incoming id is kept so the web tier and this process share one.
  // First in the chain so a request refused by a body parser still has
  // an id in the request log.
  app.use(requestIdMiddleware);
  // Lets a write that is still waiting in line give up its place when
  // the client closes the connection (common/keyed-gate.ts).
  app.use(requestAbortMiddleware());
  // One JSON line per request on stdout, for a log shipper and a SIEM.
  // Off unless REQUEST_LOG is set. docs/operations/request-log.md.
  if (requestLogEnabled()) {
    app.use(requestLogMiddleware());
    processLogger.log('Request log on: one JSON line per request on stdout.');
  }
  // A JSON body must arrive within a bounded time. requestTimeout is
  // off below for multipart imports; this keeps every other route
  // bounded. Registered first so it runs before the body parsers.
  app.use(bodyReadDeadline());
  // Requests straight from the script network get the edge's guarantees
  // back: hidden routes stay hidden and the caller address is the real one.
  app.use(scriptNetGuard());
  // Anonymous routes are typed for one string per key; a repeated key
  // arrives as an array and used to throw a 500.
  app.use('/api/public', rejectRepeatedQueryKeys);
  // JSON bodies up to 10 MB instead of Express's 100 KB (#679).
  configureBodyParsers(app);
  // Prometheus /metrics and per-route request timing. Installs nothing
  // unless METRICS_TOKEN is set; outside the /api prefix, so neither
  // shipped Caddy config routes it. See docs/operations/metrics.md.
  installMetrics(app);
  // Native ws adapter for presence Phase 1.5 (#156). Kept off
  // socket.io so we do not add another realtime protocol stack.
  app.useWebSocketAdapter(new WsAdapter(app));
  // Per-route CORS: the open-data surface (/api/public/*, /health)
  // answers any origin read-only; everything else answers only the
  // origins in CORS_ALLOWED_ORIGINS, which defaults to none. The
  // portal's own browser traffic is same-origin in prod (Caddy) and
  // BFF-proxied in dev, so it needs no entry. See common/cors.ts.
  const corsLogger = new Logger('Cors');
  const allowedOrigins = parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS, (entry) =>
    corsLogger.warn(`Ignoring CORS_ALLOWED_ORIGINS entry that is not an origin: ${entry}`),
  );
  if (allowedOrigins.length > 0) {
    corsLogger.log(`Cross-origin callers allowed: ${allowedOrigins.join(', ')}`);
  }
  // PUBLIC_CORS_ORIGINS narrows who may read the open-data routes from a
  // browser. A bad value throws here, before the server listens.
  const publicCors = parsePublicCorsOrigins(process.env.PUBLIC_CORS_ORIGINS);
  if (publicCors.origin !== '*') {
    corsLogger.log(
      `Open-data routes cross-origin: ${
        publicCors.origin === false ? 'off' : (publicCors.origin as string[]).join(', ')
      }`,
    );
  }
  app.enableCors((req, cb) => cb(null, corsOptionsFor(req, allowedOrigins, publicCors)));
  // Don't advertise the Express framework over the wire.  The
  // default `x-powered-by: Express` header is informational only,
  // but it hands an attacker exact version targeting.
  app.disable('x-powered-by');
  // Trust exactly one proxy hop: Caddy, which is the only thing that
  // ever talks to this process in the shipped topology.
  //
  // Without this, `req.ip` is the connection peer, i.e. Caddy's own
  // container address on every request, so ThrottlerGuard (whose
  // default tracker is literally `req.ip`) put the entire internet in
  // ONE bucket per route. That is broken in both directions at once: a
  // single abusive client exhausts the budget for every other visitor,
  // and no individual client is ever limited.
  //
  // `1` and not `true`: Caddy APPENDS the real peer to X-Forwarded-For
  // rather than replacing it, so with one trusted hop Express reads the
  // rightmost entry, which Caddy wrote. `true` would take the leftmost,
  // which is whatever the caller sent, and would hand out a fresh
  // rate-limit budget per forged header. That is the same trap
  // feedback.controller.ts documents for its own clientIp() (#0.9.13);
  // keep the two consistent if the proxy topology ever changes.
  //
  // Behind another proxy (a WAF or load balancer in front of Caddy) the
  // operator sets TRUSTED_PROXY_HOPS to how many proxies that is, and
  // Caddy trusts them with TRUSTED_PROXY_CIDRS. See client-address.ts
  // and docs/operations/behind-a-waf.md.
  app.set('trust proxy', trustProxySetting());
  if (trustedProxyHops() > 0) app.use(normalizeForwardedFor());
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.setGlobalPrefix('api', {
    exclude: ['/health', '/docs', ...OAUTH_WELL_KNOWN_PATHS],
  });

  // Swagger UI is useful in dev and CI but exposes the full API
  // surface (endpoints, schemas, request shapes) to anyone who
  // hits /docs in production.  Gate behind ENABLE_SWAGGER so prod
  // ships without it and local dev opt-ins via NODE_ENV=development
  // (the dev compose sets this implicitly).
  const enableSwagger = process.env.ENABLE_SWAGGER === '1' || process.env.NODE_ENV !== 'production';
  if (enableSwagger) {
    const swagger = new DocumentBuilder()
      .setTitle('GratisGIS Portal API')
      .setDescription('Users, groups, items, sharing, and feature services.')
      .setVersion('0.0.0')
      .addBearerAuth()
      .build();
    SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, swagger));
  }

  // Node 18+ drops any request that takes longer than 300 s to arrive
  // (server.requestTimeout). A large import on the multipart
  // `POST /ingest/stage` path can take far longer than that on a slow
  // uplink, so the cap is turned off here. Caddy sits in front and
  // headersTimeout still bounds a client that never sends its headers;
  // bodyReadDeadline above bounds every non-multipart body.
  const httpServer = app.getHttpServer() as { requestTimeout?: number };
  httpServer.requestTimeout = 0;

  const port = Number(process.env.PORT ?? 4000);
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`portal-api listening on http://localhost:${port}`);
  writeStartupStatus('ready');
}

// A failed startup (a throwing onModuleInit, a port in use) used to be
// caught by the unhandledRejection logger above and the process kept
// running with no listener, so the container never restarted. Exit
// instead and let the restart policy try again.
bootstrap().catch((err: unknown) => {
  const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
  processLogger.error(`Startup failed: ${text}`);
  writeStartupStatus('failed', { log: `Startup failed: ${text}` });
  process.exit(1);
});
