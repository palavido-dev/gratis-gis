// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
// puppeteer-core has been ESM-only since v25, and this app emits
// CommonJS. That works only because Node >=22.12 can `require()` an
// ESM module, which is why the root `engines.node` floor is 22.12.0
// and not 22. Dropping that floor turns this line into a boot-time
// ERR_REQUIRE_ESM for the whole API, not just for printing.
import puppeteer from 'puppeteer-core';
import { type BasemapData, type MapData } from '@gratis-gis/shared-types';

import { PrismaService } from '../prisma/prisma.service.js';
import {
  answerPrintRequest,
  createPrintFetchBudget,
  createPrintRequestFilter,
} from './print-request-filter.js';
import { BasemapKeyResolver } from '../items/basemap-key.js';
import { ItemsService } from '../items/items.service.js';
import { AuthSyncService, type AuthUser } from '../auth/auth-sync.service.js';
import { PrintReadCredentialService } from '../auth/print-read-credential.service.js';
import { printTemplatePaper } from './print-paper.js';
import { printReadItemIds } from './print-read-scope.js';
import { hostRoutingEnabled, tenantOrigin } from '../common/tenant-host.js';
import { OrgSlots } from '../common/org-slots.js';
import { chromiumEndpoints } from '../common/chromium-endpoints.js';

export interface RenderJobBundle {
  userId: string;
  userDisplayName: string;
  templateId: string;
  mapId: string;
  parameterValues: Record<string, string>;
  template: { id: string; title: string; type: string; data: unknown };
  map: { id: string; title: string; type: string; data: unknown };
  /**
   * #159 Phase 2.4: the resolved basemap blob for `map.data.basemap`,
   * fetched server-side under the originating user's permissions
   * via the items service. Null when the bound map has no basemap
   * set, or when the basemap is no longer visible to the user. The
   * snapshot renderer falls back to a vanilla OSM raster in those
   * cases so the print still produces a sensible page.
   */
  basemap: BasemapData | null;
  /**
   * Per-job print read credential for this user (see
   * print-read-credential.ts). The preview page sends it on its layer
   * data fetches so layers that are not public still print. Reads
   * only the ids printReadItemIds finds in the map, for one minute.
   */
  readCredential: string;
}

/**
 * #159 Phase 2 server-side render path.
 *
 * Connects to one of the configured Chromium sidecars (infra/chromium)
 * (load-balanced random pick), navigates to the internal
 * print-preview route on portal-web, renders the page at the
 * template's paper size, returns the PDF bytes.
 *
 * Authentication for the preview route: portal-api mints a
 * single-use token, stores it as a PrintRenderToken row with a
 * 60-second TTL,
 * and hands the chromium sidecar a URL with `?renderToken=...`.
 * The preview route on portal-web validates the token against
 * a portal-api callback before rendering, so the public can't
 * just hit the preview URL and exfiltrate map data they can't
 * otherwise read.
 */
const TOKEN_TTL_MS = 60_000;

/** Renders one API process runs at once (two Chromium sidecars, three sessions each). */
const MAX_CONCURRENT_RENDERS = 4;

/** Who holds the render slots, so one org cannot take them all. */

/** What a render learned about its own completeness. */
export interface PrintRenderNotes {
  /** Layers the sheet named as not drawn. */
  incompleteLayers?: string[];
  /** A map on the sheet was not finished when the page was captured. */
  unfinished?: boolean;
  /** Visible layers left off because the print's scale is outside their zoom range. */
  outOfRangeLayers?: string[];
}

/** Longest URL-encoded layer list the header carries. */
const INCOMPLETE_LAYERS_HEADER_MAX = 2000;

/**
 * As many whole names as fit in the header. A single name too long for it on its own is cut
 * (with an ellipsis) rather than dropped, so the list is never empty when there is something to name.
 */
function fitLayerNames(names: string[]): string[] {
  const fit: string[] = [];
  for (const name of names) {
    if (encodeURIComponent(JSON.stringify([...fit, name])).length <= INCOMPLETE_LAYERS_HEADER_MAX) {
      fit.push(name);
      continue;
    }
    if (fit.length === 0) {
      let cut = Array.from(name);
      while (
        cut.length > 1 &&
        encodeURIComponent(JSON.stringify([`${cut.join('')}…`])).length >
          INCOMPLETE_LAYERS_HEADER_MAX
      ) {
        cut = cut.slice(0, Math.max(1, Math.floor(cut.length * 0.9)));
      }
      fit.push(`${cut.join('')}…`);
    }
    break;
  }
  return fit;
}

/**
 * Says on the response whether the PDF may be missing content: a count
 * of failed layers, a flag for a map captured before it finished, and
 * as many WHOLE layer names as fit (the count covers the rest). The
 * client treats any of these headers as "incomplete", so a list it
 * cannot read still warns.
 */
export function setIncompleteHeaders(
  res: { setHeader(name: string, value: string): unknown },
  notes: PrintRenderNotes,
): void {
  // Not an incomplete print: the map hides these at this scale. Said apart from failures.
  const hidden = notes.outOfRangeLayers ?? [];
  if (hidden.length > 0) {
    res.setHeader('x-print-out-of-range-count', String(hidden.length));
    const fitHidden = fitLayerNames(hidden);
    if (fitHidden.length > 0) {
      res.setHeader('x-print-out-of-range-layers', encodeURIComponent(JSON.stringify(fitHidden)));
    }
  }
  const layers = notes.incompleteLayers ?? [];
  if (layers.length === 0 && !notes.unfinished) return;
  res.setHeader('x-print-incomplete-count', String(layers.length));
  if (notes.unfinished) res.setHeader('x-print-incomplete-unfinished', '1');
  const fit = fitLayerNames(layers);
  if (fit.length > 0) {
    res.setHeader('x-print-incomplete-layers', encodeURIComponent(JSON.stringify(fit)));
  }
}

@Injectable()
export class PrintRenderService {
  /** Renders running in this process; see MAX_CONCURRENT_RENDERS. */
  private activeRenders = 0;
  private readonly orgRenders = new OrgSlots(MAX_CONCURRENT_RENDERS);

  private readonly log = new Logger(PrintRenderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly authSync: AuthSyncService,
    private readonly printRead: PrintReadCredentialService,
    @Optional() private readonly basemapKeys?: BasemapKeyResolver,
  ) {}

  /**
   * Validate a render token against its PrintRenderToken row.
   * Used by the preview route's "is this caller legit?" callback.
   * Tokens are single-use: a successful validation consumes the
   * entry.
   */
  async consumeToken(
    token: string,
  ): Promise<{ userId: string; templateId: string; mapId: string } | null> {
    // DELETE is the atomic single-use claim: exactly one caller, on
    // either replica, can remove a given row. A row that is not found
    // (unknown or already consumed) throws P2025, which we treat as a
    // null result.
    let row;
    try {
      row = await this.prisma.printRenderToken.delete({ where: { token } });
    } catch {
      return null;
    }
    if (row.expiresAt.getTime() < Date.now()) return null;
    return {
      userId: row.userId,
      templateId: row.templateId,
      mapId: row.mapId,
    };
  }

  /**
   * #159 Phase 2.2: single-shot load that the print-preview
   * route calls instead of consume + 2 item fetches. Validates
   * the token, resolves the user record, fetches the template +
   * map items with the user's permissions, and returns the
   * complete render bundle. Consuming + loading in one call
   * keeps the token surface area minimal (one network round
   * trip from chromium-network -> portal-api).
   */
  async loadJobByToken(token: string): Promise<RenderJobBundle | null> {
    const claims = await this.consumeToken(token);
    if (!claims) return null;
    // The same principal every other server-side path builds: null for
    // a deleted user, real org slug, groups in the trash excluded, real
    // capabilities. A hand-rolled copy here had drifted on all four.
    const authUser = await this.authSync.principalForUserId(claims.userId);
    if (!authUser) return null;
    const user = await this.prisma.user.findFirst({
      where: { id: claims.userId },
      select: { id: true, fullName: true, username: true },
    });
    if (!user) return null;
    const [template, map] = await Promise.all([
      this.items.get(authUser, claims.templateId),
      this.items.get(authUser, claims.mapId),
    ]);
    // Phase 2.4: resolve the bound map's basemap so the snapshot
    // renders against the right tiles. We skip the fetch when the
    // map has no basemap set (legacy / unconfigured) and swallow
    // a permission failure as null so a basemap the user can't
    // read drops back to the OSM raster fallback rather than
    // failing the whole render.
    // The map as this person may read it, so a layer they cannot open is never drawn or named.
    const readableMap = (await this.items.filterMapForViewer(authUser, map.data)) as MapData | null;
    let basemap: BasemapData | null = null;
    const basemapId = (map.data as MapData | null)?.basemap ?? '';
    if (basemapId) {
      try {
        const basemapItem = await this.items.get(authUser, basemapId);
        if (basemapItem.type === 'basemap') {
          // A keyed basemap needs the provider key filled in to draw
          // (#854), for the same readers as everywhere else.
          const withKey = this.basemapKeys
            ? await this.basemapKeys.resolveOne(basemapItem, authUser.orgId)
            : basemapItem;
          basemap = (withKey.data ?? null) as BasemapData | null;
        }
      } catch {
        basemap = null;
      }
    }
    const userDisplayName =
      (user.fullName && user.fullName.trim().length > 0 ? user.fullName : null) ??
      user.username ??
      'Reviewer';
    return {
      userId: user.id,
      userDisplayName: userDisplayName.slice(0, 200),
      templateId: claims.templateId,
      mapId: claims.mapId,
      parameterValues: {},
      template: {
        id: template.id,
        title: template.title,
        type: template.type,
        data: template.data,
      },
      map: {
        id: map.id,
        title: map.title,
        type: map.type,
        data: readableMap,
      },
      basemap,
      readCredential: this.printRead.mint(user.id, printReadItemIds(readableMap)),
    };
  }

  async render(
    user: AuthUser,
    args: {
      templateId: string;
      mapId: string;
      parameterValues?: Record<string, string>;
      /** Requester's IANA time zone and locale, for date tokens. */
      timeZone?: string;
      locale?: string;
    },
    /** Filled in while rendering: layers the sheet could not draw, so
     *  the caller can warn before anyone downloads the PDF. */
    notes?: PrintRenderNotes,
  ): Promise<Buffer> {
    // 1. Load + permission-check both items via the items service.
    const template = await this.items.get(user, args.templateId);
    if (template.type !== 'print_template') {
      throw new BadRequestException(`Item ${args.templateId} is not a print_template`);
    }
    const map = await this.items.get(user, args.mapId);
    if (map.type !== 'map') {
      throw new BadRequestException(`Item ${args.mapId} is not a map`);
    }
    // Everything that can refuse the request runs before a render slot
    // is taken, so a refused request never holds one.
    const { inches } = printTemplatePaper(template.data);

    // 2. Mint a render token in the shared store (PrintRenderToken).
    // In-memory would fail across the 2-replica prod topology: the
    // sidecar's consume callback lands on either replica.
    const token = randomBytes(24).toString('hex');
    await this.prisma.printRenderToken.create({
      data: {
        token,
        userId: user.id,
        templateId: args.templateId,
        mapId: args.mapId,
        expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
      },
    });
    // Opportunistically sweep expired tokens so an unconsumed mint
    // cannot grow the table unbounded (fire-and-forget).
    this.prisma.printRenderToken
      .deleteMany({ where: { expiresAt: { lt: new Date() } } })
      .catch(() => {
        /* best effort */
      });

    // 3. Pick a chromium endpoint at random for load balancing.
    const endpoints = chromiumEndpoints();
    if (endpoints.length === 0) {
      throw new ServiceUnavailableException(
        'No chromium endpoints configured (CHROMIUM_WS_ENDPOINTS)',
      );
    }
    const endpoint = endpoints[Math.floor(Math.random() * endpoints.length)]!;
    const previewBase = process.env.PRINT_PREVIEW_BASE_URL ?? 'http://portal-web:3000';

    // 4. Build the preview URL with the token + parameter values
    //    encoded as a single ?p=<base64-json> blob so the URL
    //    stays short even for templates with many parameters.
    // A layout still carrying the seeded "Map Title" placeholder would
    // print that literal text, so it takes the map's own name unless
    // the caller supplied a title.
    const paramValues: Record<string, string> = { ...(args.parameterValues ?? {}) };
    const titleDecl = (
      template.data as { parameters?: { id: string; defaultValue?: string }[] } | null
    )?.parameters?.find((p) => p.id === 'title');
    if (
      paramValues['title'] === undefined &&
      titleDecl?.defaultValue === 'Map Title' &&
      map.title
    ) {
      paramValues['title'] = map.title;
    }
    const paramsBlob = Buffer.from(JSON.stringify(paramValues)).toString('base64url');
    const previewUrl =
      `${previewBase}/print-preview/${encodeURIComponent(args.templateId)}` +
      `?map=${encodeURIComponent(args.mapId)}` +
      `&renderToken=${encodeURIComponent(token)}` +
      `&p=${paramsBlob}` +
      (args.timeZone ? `&tz=${encodeURIComponent(args.timeZone)}` : '') +
      (args.locale ? `&lc=${encodeURIComponent(args.locale)}` : '');

    // 5. Connect, navigate, page.pdf, return bytes.
    // Renders hold a Chromium page for up to 45 s and buffer the
    // page's third-party resources in this process, so a replica runs
    // only a few at once and turns the rest away.
    if (this.activeRenders >= MAX_CONCURRENT_RENDERS) {
      throw new ServiceUnavailableException('The print service is busy. Try again in a minute.');
    }
    if (this.orgRenders.atShare(user.orgId)) {
      throw new HttpException(
        'Your organization has its share of print renders running. Try again in a minute.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.activeRenders += 1;
    this.orgRenders.take(user.orgId);
    // From here on every path, a throw included, ends in the finally
    // below, which gives the slot back.
    const renderDone = new AbortController();
    let browser: Awaited<ReturnType<typeof puppeteer.connect>> | undefined;
    // A context of its own per render: storage (cookies, local and
    // session storage, the Cache Storage a map library may fill) is
    // never shared between two renders, which can be for different
    // people of different organizations.
    let context:
      | Awaited<ReturnType<Awaited<ReturnType<typeof puppeteer.connect>>['createBrowserContext']>>
      | undefined;
    try {
      const budget = createPrintFetchBudget(renderDone.signal);
      browser = await puppeteer.connect({ browserWSEndpoint: endpoint });
      context = await browser.createBrowserContext();
      const page = await context.newPage();
      // On an install that routes by address the web app and the API
      // learn the org from the address the request was sent to. The
      // render goes to an internal name, so it says which address it
      // is for. The headers go only on requests to the portal's own
      // web app: sent to a tile server they fail its CORS preflight
      // and the basemap prints blank (print-request-filter.ts).
      let forwardHeaders: Record<string, string> | undefined;
      if (hostRoutingEnabled()) {
        const origin = tenantOrigin(user.orgSlug);
        if (origin !== null) {
          const u = new URL(origin);
          forwardHeaders = {
            'x-forwarded-host': u.host,
            'x-forwarded-proto': u.protocol.replace(':', ''),
          };
        }
      }
      try {
        // Every request the page makes goes through the filter, so a
        // user-authored URL cannot reach an internal host from here.
        // Third-party URLs are fetched by portal-api through safeFetch
        // and answered with respond(), so Chromium never resolves a
        // name the check did not see.
        const decide = createPrintRequestFilter([
          previewBase,
          process.env.PUBLIC_URL,
          process.env.PORTAL_BASE_URL,
        ]);
        await page.setRequestInterception(true);
        page.on('request', (request) => {
          void answerPrintRequest(request, decide, undefined, budget, forwardHeaders);
        });
        await page.setViewport({
          width: Math.round(inches.w * 96),
          height: Math.round(inches.h * 96),
        });
        await page.goto(previewUrl, {
          waitUntil: 'networkidle0',
          timeout: 30_000,
        });
        // The preview page sets body[data-map-ready="true"] once
        // every map snapshot on the sheet has settled, and at once
        // for a template with no Map element. Wait up to 15s so the
        // captured PDF contains the rendered map rather than a
        // blank canvas; each snapshot reports by 12s at the latest.
        try {
          await page.waitForSelector('body[data-map-ready="true"]', {
            timeout: 15_000,
          });
        } catch {
          // Map didn't signal in time; capture whatever's there.
          this.log.warn(
            `Map-ready signal timed out for template ${args.templateId}; capturing anyway`,
          );
          if (notes) notes.unfinished = true;
        }
        // The sheet lists layers it could not draw on the body, so the
        // caller can say so next to the download button.
        if (notes) {
          try {
            const raw = await page.evaluate("document.body.dataset.incompleteLayers || ''");
            const parsed: unknown = typeof raw === 'string' && raw ? JSON.parse(raw) : [];
            if (Array.isArray(parsed)) {
              notes.incompleteLayers = parsed
                .filter((x): x is string => typeof x === 'string')
                .slice(0, 200);
            }
            const hiddenRaw = await page.evaluate("document.body.dataset.outOfRangeLayers || ''");
            const hiddenParsed: unknown =
              typeof hiddenRaw === 'string' && hiddenRaw ? JSON.parse(hiddenRaw) : [];
            if (Array.isArray(hiddenParsed)) {
              notes.outOfRangeLayers = hiddenParsed
                .filter((x): x is string => typeof x === 'string')
                .slice(0, 200);
            }
            const unfinished = await page.evaluate("document.body.dataset.mapUnfinished === '1'");
            if (unfinished === true) notes.unfinished = true;
          } catch {
            // Could not read the sheet's own report: say so rather
            // than let a clean-looking print through.
            notes.unfinished = true;
          }
        }
        // Margins stay at 0: starter (and designer) layouts already
        // inset elements by paper.marginIn inside the full-page
        // canvas. Applying marginIn again here shrunk the content
        // area and could push the whole sheet off the captured page
        // for landscape templates, producing blank PDFs.
        const pdf = await page.pdf({
          printBackground: true,
          preferCSSPageSize: false,
          width: `${inches.w}in`,
          height: `${inches.h}in`,
          margin: { top: '0in', right: '0in', bottom: '0in', left: '0in' },
        });
        // puppeteer.page.pdf returns Uint8Array on recent versions;
        // wrap as a Buffer so the controller can stream it.
        return Buffer.from(pdf);
      } finally {
        await page.close().catch(() => undefined);
        // Stop every third-party fetch this page started.
        renderDone.abort();
        for (const wake of budget.waiting.splice(0)) wake();
      }
    } finally {
      renderDone.abort();
      this.activeRenders -= 1;
      this.orgRenders.release(user.orgId);
      await context?.close().catch(() => undefined);
      await browser?.disconnect().catch(() => undefined);
    }
  }
}
