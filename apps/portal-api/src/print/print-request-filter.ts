// SPDX-License-Identifier: AGPL-3.0-or-later
import { safeFetch, type SafeFetchOptions } from '../common/net-guards.js';

/**
 * Which requests the print renderer's Chromium may make, and how.
 *
 * Chromium sits on the internal network beside postgres, MinIO,
 * Keycloak, and portal-api, and the page it renders loads URLs that
 * users author: image elements, basemap styles and tiles, service
 * layers. Without a filter, a print template with an image at
 * http://minio:9000/... or http://169.254.169.254/... makes Chromium
 * fetch it from inside the network and embed the answer in the PDF.
 *
 * Decisions:
 *  - `continue`: the preview page's own origin (portal-web) and the
 *    portal's public origins, which serve the page, its assets, and
 *    the API it calls; data: and blob: URLs, which never leave the
 *    browser.
 *  - `fetch`: any other http(s) URL. portal-api fetches it through
 *    safeFetch, which resolves the name once, refuses private
 *    addresses, and dials the address it checked. Chromium gets the
 *    answer through request.respond() and never resolves the name
 *    itself. Checking the name here and letting Chromium resolve it
 *    again would let a host that answers public first and private
 *    second (DNS rebinding) through.
 *  - `abort`: everything else.
 */
export type PrintRequestDecision = 'continue' | 'fetch' | 'abort';

export function createPrintRequestFilter(
  trustedBases: ReadonlyArray<string | undefined>,
): (url: string) => PrintRequestDecision {
  const trusted = new Set<string>();
  for (const base of trustedBases) {
    if (!base) continue;
    try {
      trusted.add(new URL(base).origin);
    } catch {
      // Not a URL; trust nothing for it.
    }
  }
  return (raw: string): PrintRequestDecision => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return 'abort';
    }
    if (url.protocol === 'data:' || url.protocol === 'blob:') return 'continue';
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'abort';
    if (trusted.has(url.origin)) return 'continue';
    return 'fetch';
  };
}

/** The parts of a Puppeteer HTTPRequest this module uses. */
export interface InterceptedRequest {
  url(): string;
  method(): string;
  /** Puppeteer's resource type ('image', 'fetch', 'xhr', 'font' ...). */
  resourceType?(): string;
  headers(): Record<string, string>;
  postData(): string | undefined;
  continue(overrides?: { headers?: Record<string, string> }): Promise<void>;
  abort(reason: 'blockedbyclient'): Promise<void>;
  respond(response: {
    status: number;
    headers: Record<string, string>;
    body: Buffer;
  }): Promise<void>;
}

type Fetcher = (url: string, init: RequestInit, options: SafeFetchOptions) => Promise<Response>;

/** One resource on a printed page: a tile, an image, a style. */
const PRINT_RESOURCE_MAX_BYTES = 50 * 1024 * 1024;

const PROXIED_METHODS = new Set(['GET', 'HEAD', 'POST', 'OPTIONS']);

/** Request headers never sent on to a third-party host. */
const DROP_REQUEST_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'host',
  'connection',
  'content-length',
  // Set on the render's own page to name the org's address; not for
  // a third party.
  'x-forwarded-host',
  'x-forwarded-proto',
]);

/**
 * Response headers not handed back to Chromium. The body is already
 * decoded and buffered, so length and encoding no longer describe it,
 * and a third-party cookie has no business in the print session.
 */
const DROP_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'content-encoding',
  'content-length',
  'x-forwarded-host',
  'x-forwarded-proto',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

/**
 * Limits shared by every third-party fetch of one render. Each fetch
 * is buffered in the API process, so without them a template with a
 * hundred slow 49 MB images held gigabytes, and the fetches kept
 * running after the page closed.
 */
export interface PrintFetchBudget {
  /** Aborted when the render ends; stops every fetch still running. */
  signal: AbortSignal;
  /** Bytes the render may still buffer. */
  remainingBytes: number;
  /** Fetches allowed at once. */
  maxParallel: number;
  inFlight: number;
  waiting: Array<() => void>;
  /** Set when a fetch was refused because the byte budget ran out. */
  spent?: boolean;
  /** Image, tile and data fetches the portal made for the page that did not succeed. */
  failedFetches?: number;
}

/** Total third-party bytes one render may buffer. */
const PRINT_RENDER_MAX_BYTES = 200 * 1024 * 1024;
/** Third-party fetches one render may run at once. */
const PRINT_RENDER_MAX_PARALLEL = 6;
/** Longest a single third-party fetch may take, body included. */
const PRINT_RESOURCE_TIMEOUT_MS = 20_000;

export function createPrintFetchBudget(signal: AbortSignal): PrintFetchBudget {
  return {
    signal,
    remainingBytes: PRINT_RENDER_MAX_BYTES,
    maxParallel: PRINT_RENDER_MAX_PARALLEL,
    inFlight: 0,
    waiting: [],
  };
}

async function takeSlot(budget: PrintFetchBudget): Promise<void> {
  while (budget.inFlight >= budget.maxParallel) {
    if (budget.signal.aborted) throw new Error('render ended');
    await new Promise<void>((resolve) => budget.waiting.push(resolve));
  }
  budget.inFlight += 1;
}

function releaseSlot(budget: PrintFetchBudget): void {
  budget.inFlight -= 1;
  budget.waiting.shift()?.();
}

/**
 * Answer one intercepted request according to the filter. Never
 * throws: a failure aborts that one request so the render goes on.
 */
export async function answerPrintRequest(
  request: InterceptedRequest,
  decide: (url: string) => PrintRequestDecision,
  fetcher: Fetcher = safeFetch,
  budget?: PrintFetchBudget,
  /**
   * Headers added only to requests that go straight to the portal's own web app.
   * Setting them for the whole page would send them to third parties too, whose
   * CORS preflight does not allow them, and every tile would fail.
   */
  forwardHeaders?: Record<string, string>,
): Promise<void> {
  const decision = decide(request.url());
  try {
    if (decision === 'continue') {
      if (forwardHeaders && /^https?:/i.test(request.url())) {
        await request.continue({ headers: { ...request.headers(), ...forwardHeaders } });
      } else {
        await request.continue();
      }
      return;
    }
    const method = request.method().toUpperCase();
    if (decision === 'abort' || !PROXIED_METHODS.has(method)) {
      await request.abort('blockedbyclient');
      return;
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers())) {
      if (!DROP_REQUEST_HEADERS.has(k.toLowerCase())) headers[k] = v;
    }
    const init: RequestInit = { method, headers };
    const body = request.postData();
    if (body !== undefined && method === 'POST') init.body = body;
    let buf: Buffer;
    let res: Response;
    if (budget) await takeSlot(budget);
    try {
      if (budget && (budget.signal.aborted || budget.remainingBytes <= 0)) {
        if (!budget.signal.aborted) budget.spent = true;
        throw new Error('render budget spent');
      }
      const timeout = AbortSignal.timeout(PRINT_RESOURCE_TIMEOUT_MS);
      init.signal = budget ? AbortSignal.any([budget.signal, timeout]) : timeout;
      const cap = Math.min(
        PRINT_RESOURCE_MAX_BYTES,
        budget?.remainingBytes ?? PRINT_RESOURCE_MAX_BYTES,
      );
      try {
        res = await fetcher(request.url(), init, { maxBytes: cap });
      } catch (err) {
        // A response cut short because the page's budget was lower than the usual
        // per-resource limit means the budget ran out, which the caller reports.
        if (
          budget &&
          cap < PRINT_RESOURCE_MAX_BYTES &&
          err instanceof Error &&
          /larger than \d+ bytes/.test(err.message)
        ) {
          budget.spent = true;
        }
        throw err;
      }
      buf = Buffer.from(await res.arrayBuffer());
      if (budget) budget.remainingBytes -= buf.byteLength;
    } finally {
      if (budget) releaseSlot(budget);
    }
    const out: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      if (!DROP_RESPONSE_HEADERS.has(key.toLowerCase())) out[key] = value;
    });
    await request.respond({ status: res.status, headers: out, body: buf });
  } catch {
    // A tile or data fetch that did not work is counted, so the book can flag the page.
    // Fonts, sprites and the like are not: a page prints fine without them.
    if (budget && decision === 'fetch' && !budget.signal.aborted) {
      const kind = request.resourceType?.() ?? '';
      if (kind === 'image' || kind === 'fetch' || kind === 'xhr') {
        budget.failedFetches = (budget.failedFetches ?? 0) + 1;
      }
    }
    await request.abort('blockedbyclient').catch(() => undefined);
  }
}
