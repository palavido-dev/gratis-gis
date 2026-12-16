// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one place the MCP server talks HTTP to portal-api.
 *
 * A client is built per credential, not per process, so a transport
 * that serves many callers (the stdio server serves one; an HTTP
 * endpoint serves many) gives each call its own token. `fetch` is
 * injectable so tool handlers can be tested against canned responses.
 */
import { TOKEN_SETUP_HINT } from './auth-token.js';
import { redactPortalSecrets } from './redact.js';
import { PortalHttpError } from './safety.js';

export interface PortalClientConfig {
  /** portal-api origin, no trailing slash. */
  baseUrl: string;
  /** Bearer credential for this caller. Absent means anonymous. */
  token?: string | undefined;
  userAgent: string;
  /** Shown when a tool needs a credential and there is none. */
  missingTokenMessage?: string | undefined;
  /** The portal's web address, when known; else read from portal-info. */
  webBaseUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
}

export interface PortalResponse {
  body: unknown;
  headers: Headers;
}

export interface PortalClient {
  readonly baseUrl: string;
  /** GET that needs a credential. */
  get(path: string): Promise<unknown>;
  /** GET that also returns the response headers (X-Total-Count). */
  getWithHeaders(path: string): Promise<PortalResponse>;
  /** GET on a route that is public; attaches the token if there is one. */
  getPublic(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
  /**
   * Absolute web URL for a portal page path ("/items/<id>"), or
   * undefined when the portal's web address cannot be determined.
   */
  webUrl(path: string): Promise<string | undefined>;
}

const DEFAULT_MISSING_TOKEN = [
  'No portal credential was provided.',
  TOKEN_SETUP_HINT,
].join('\n');

/**
 * Drop trailing slashes with a plain loop. A regex such as /\/+$/ can
 * take quadratic time on a long run of slashes followed by another
 * character; the addresses here come from configuration or from the
 * portal, but there is no reason to keep the pattern.
 */
export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end--;
  return url.slice(0, end);
}

export function createPortalClient(cfg: PortalClientConfig): PortalClient {
  const doFetch = cfg.fetch ?? fetch;
  const baseUrl = trimTrailingSlashes(cfg.baseUrl);

  async function request(
    method: 'GET' | 'POST',
    path: string,
    opts: { body?: unknown; requireAuth: boolean },
  ): Promise<PortalResponse> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': cfg.userAgent,
    };
    if (opts.requireAuth) {
      if (!cfg.token) {
        throw new Error(cfg.missingTokenMessage ?? DEFAULT_MISSING_TOKEN);
      }
      headers.authorization = `Bearer ${cfg.token}`;
    } else if (cfg.token) {
      // Public routes ignore auth; attach when present so operators
      // with a key configured do not surprise themselves.
      headers.authorization = `Bearer ${cfg.token}`;
    }
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await doFetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new PortalHttpError(
        res.status,
        text || res.statusText,
        opts.requireAuth && (res.status === 401 || res.status === 403)
          ? TOKEN_SETUP_HINT
          : undefined,
      );
    }
    if (res.status === 204) return { body: null, headers: res.headers };
    const text = await res.text();
    if (!text) return { body: null, headers: res.headers };
    try {
      return {
        body: redactPortalSecrets(JSON.parse(text) as unknown),
        headers: res.headers,
      };
    } catch {
      throw new Error(
        `The portal answered ${method} ${path.split('?')[0]} with something that is not JSON. ` +
          'Check that the base URL points at portal-api (it serves /api/...), not at the web app.',
      );
    }
  }

  let webBase: Promise<string | undefined> | undefined;
  function resolveWebBase(): Promise<string | undefined> {
    webBase ??= (async () => {
      if (cfg.webBaseUrl) return trimTrailingSlashes(cfg.webBaseUrl);
      try {
        const { body } = await request('GET', '/api/portal-info', {
          requireAuth: false,
        });
        const apiBase = (body as { api?: { baseUrl?: unknown } } | null)?.api
          ?.baseUrl;
        if (typeof apiBase !== 'string' || apiBase.length === 0) return undefined;
        return trimTrailingSlashes(apiBase).replace(/\/api$/, '');
      } catch {
        return undefined;
      }
    })();
    return webBase;
  }

  return {
    baseUrl,
    get: async (path) => (await request('GET', path, { requireAuth: true })).body,
    getWithHeaders: (path) => request('GET', path, { requireAuth: true }),
    getPublic: async (path) =>
      (await request('GET', path, { requireAuth: false })).body,
    post: async (path, body) =>
      (await request('POST', path, { body, requireAuth: true })).body,
    webUrl: async (path) => {
      const base = await resolveWebBase();
      return base ? `${base}${path}` : undefined;
    },
  };
}
