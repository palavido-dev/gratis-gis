// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';

import { safeFetch } from '../common/net-guards.js';

/**
 * Write client for the ArcGIS sharing and feature service REST APIs
 * (#870). The import client is read-only on purpose; this is its
 * counterpart for the export, and it holds three promises:
 *
 *  - Every call goes through `safeFetch`, so a target that resolves to a
 *    private address is refused like any other outbound call.
 *  - The admin's token travels in the POST body, never in a URL, and
 *    only to the portal or a server the portal lists as its own. A
 *    service address the portal hands back that points anywhere else is
 *    refused before the token is sent.
 *  - A throttled call (HTTP 429 or 503, or an ArcGIS error envelope with
 *    code 429) is waited out with backoff and tried again, honouring
 *    Retry-After. A call that may have half-succeeded (anything not
 *    marked idempotent) is never retried after a dropped connection,
 *    because that could send the same features twice.
 */

const JSON_MAX_BYTES = 16 * 1024 * 1024;
/** Most waits for one call before the throttle is treated as a failure. */
export const MAX_THROTTLE_RETRIES = 6;
const MAX_WAIT_MS = 60_000;

export class AgoWriteError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = 'AgoWriteError';
  }
}

/** The token is no longer valid. Sign in again; the id mapping lets the run resume. */
export class AgoTokenError extends AgoWriteError {
  constructor(status: number, code: number | undefined, message: string) {
    super(status, code, message);
    this.name = 'AgoTokenError';
  }
}

export interface WriteClientConfig {
  /** Sharing REST base, e.g. https://x.maps.arcgis.com/sharing/rest. */
  portalUrl: string;
  token: string;
  /** Origins besides the portal that may receive the token. */
  extraOrigins?: Iterable<string>;
  timeoutMs?: number;
  maxRetries?: number;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Told about each wait, so the report can say the throttle was hit. */
  onThrottle?: (waitMs: number, attempt: number) => void;
  signal?: AbortSignal;
}

export interface FilePart {
  field: string;
  fileName: string;
  mime: string;
  bytes: Buffer;
}

interface CallOpts {
  idempotent?: boolean;
  file?: FilePart;
}

function stripSlash(u: string): string {
  let out = u;
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function headerSafe(s: string): string {
  return s.replace(/[\r\n"\\]/g, '_').slice(0, 200);
}

export class AgoWriteClient {
  readonly portalUrl: string;
  private readonly origins = new Set<string>();
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly onThrottle: ((waitMs: number, attempt: number) => void) | undefined;
  private readonly signal: AbortSignal | undefined;
  /** Waits caused by throttling, for the report. */
  throttleWaits = 0;
  /** False when the portal's server list could not be read. */
  serversReadable = true;

  constructor(cfg: WriteClientConfig) {
    this.portalUrl = stripSlash(cfg.portalUrl);
    this.token = cfg.token;
    this.timeoutMs = cfg.timeoutMs ?? 60_000;
    this.maxRetries = cfg.maxRetries ?? MAX_THROTTLE_RETRIES;
    this.sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = cfg.random ?? Math.random;
    this.onThrottle = cfg.onThrottle;
    this.signal = cfg.signal;
    this.origins.add(new URL(this.portalUrl).origin);
    for (const o of cfg.extraOrigins ?? []) {
      try {
        const u = new URL(o);
        if (u.protocol === 'https:') this.origins.add(u.origin);
      } catch {
        /* not a URL */
      }
    }
  }

  /** Let the token go to this server too (a server the portal reports). */
  trustOrigin(raw: string): void {
    const u = new URL(raw);
    if (u.protocol === 'https:') this.origins.add(u.origin);
  }

  /** True when the token may be sent to `url`. */
  allows(url: string): boolean {
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:') return false;
      if (this.origins.has(u.origin)) return true;
      // ArcGIS Online keeps hosted services on sibling arcgis.com hosts.
      const portalHost = new URL(this.portalUrl).hostname;
      return /(^|\.)arcgis\.com$/i.test(portalHost) && /(^|\.)arcgis\.com$/i.test(u.hostname);
    } catch {
      return false;
    }
  }

  /** Absolute URL for a path under the portal (`/content/...`) or an absolute service URL. */
  private resolve(pathOrUrl: string): string {
    const url = /^https:\/\//i.test(pathOrUrl)
      ? pathOrUrl
      : `${this.portalUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    if (!this.allows(url)) {
      throw new AgoWriteError(0, undefined, 'Refused to send the token to a server the portal does not list as its own.');
    }
    return url;
  }

  /** POST a form (or a form plus one file) and return the JSON reply. */
  async call<T = Record<string, unknown>>(
    pathOrUrl: string,
    params: Record<string, unknown> = {},
    opts: CallOpts = {},
  ): Promise<T> {
    const url = this.resolve(pathOrUrl);
    const fields: Record<string, string> = { f: 'json', token: this.token };
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      fields[k] = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
    }
    const { body, contentType } = opts.file ? multipart(fields, opts.file) : form(fields);

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await safeFetch(
          url,
          {
            method: 'POST',
            // Never follow: a redirect would carry the token body to a host
            // that was not checked.
            redirect: 'manual',
            body,
            headers: { 'Content-Type': contentType, Accept: 'application/json' },
            signal: this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
          },
          { maxBytes: JSON_MAX_BYTES },
        );
      } catch (e) {
        if (this.signal?.aborted) throw new AgoWriteError(0, undefined, 'Cancelled.');
        const msg = e instanceof Error ? e.message : String(e);
        // A dropped connection on a call that may have landed is not
        // retried unless repeating it is harmless.
        if (opts.idempotent && attempt < this.maxRetries) {
          await this.wait(attempt, null);
          continue;
        }
        throw new AgoWriteError(0, undefined, `ArcGIS network error: ${msg}`);
      }

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new AgoWriteError(res.status, undefined, 'ArcGIS answered with a redirect, which is refused so the token cannot be sent elsewhere.');
      }
      const retryAfter = res.headers.get('retry-after');
      if (res.status === 429 || res.status === 503) {
        await res.body?.cancel().catch(() => undefined);
        if (attempt >= this.maxRetries) {
          throw new AgoWriteError(res.status, undefined, 'ArcGIS kept throttling this request; stopped after waiting.');
        }
        await this.wait(attempt, retryAfter);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        if (res.status === 401 || res.status === 403) {
          throw new AgoTokenError(res.status, undefined, `ArcGIS refused the request (HTTP ${res.status}).`);
        }
        throw new AgoWriteError(res.status, undefined, `ArcGIS HTTP ${res.status}`);
      }
      let json: unknown;
      try {
        json = await res.json();
      } catch {
        throw new AgoWriteError(res.status, undefined, 'ArcGIS answered with something that is not JSON.');
      }
      const err = (json as { error?: { code?: number; message?: string; details?: string[] } } | null)?.error;
      if (err) {
        const code = typeof err.code === 'number' ? err.code : undefined;
        if (code === 498 || code === 499) {
          throw new AgoTokenError(res.status, code, 'The ArcGIS sign-in has expired. Sign in again; what was already sent is remembered.');
        }
        if (code === 429 || /too many requests|rate limit/i.test(err.message ?? '')) {
          if (attempt >= this.maxRetries) {
            throw new AgoWriteError(429, code, 'ArcGIS kept throttling this request; stopped after waiting.');
          }
          await this.wait(attempt, retryAfter);
          continue;
        }
        throw new AgoWriteError(res.status, code, err.message ?? 'ArcGIS returned an error', (err.details ?? []).map(String).slice(0, 5));
      }
      return json as T;
    }
  }

  private async wait(attempt: number, retryAfter: string | null): Promise<void> {
    let ms: number;
    const secs = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(secs) && secs >= 0) ms = secs * 1000;
    else ms = Math.min(MAX_WAIT_MS, 1000 * 2 ** attempt) * (0.5 + this.random() / 2);
    ms = Math.min(ms, MAX_WAIT_MS);
    this.throttleWaits += 1;
    this.onThrottle?.(ms, attempt + 1);
    await this.sleep(ms);
  }

  // ---------- endpoints ----------

  /** Servers the portal says are its own (hosted feature services live there). */
  async trustedServers(): Promise<string[]> {
    try {
      const body = await this.call<{ servers?: Array<{ url?: unknown }> }>('/portals/self/servers', {}, { idempotent: true });
      return (body.servers ?? []).map((s) => s.url).filter((u): u is string => typeof u === 'string');
    } catch (e) {
      if (e instanceof AgoTokenError) throw e;
      this.serversReadable = false;
      return [];
    }
  }

  portalSelf(): Promise<PortalSelf> {
    return this.call<PortalSelf>('/portals/self', {}, { idempotent: true });
  }

  async createService(args: {
    username: string;
    folderId?: string;
    name: string;
    description: string;
  }): Promise<{ itemId: string; serviceUrl: string; name: string }> {
    const base = `/content/users/${enc(args.username)}${args.folderId ? `/${enc(args.folderId)}` : ''}`;
    const r = await this.call<{ success?: boolean; itemId?: string; encodedServiceURL?: string; serviceurl?: string; name?: string }>(
      `${base}/createService`,
      {
        outputType: 'featureService',
        createParameters: {
          name: args.name,
          serviceDescription: args.description,
          hasStaticData: false,
          maxRecordCount: 2000,
          supportedQueryFormats: 'JSON',
          capabilities: 'Create,Delete,Query,Update,Editing,Uploads',
          spatialReference: { wkid: 4326 },
          allowGeometryUpdates: true,
          units: 'esriDecimalDegrees',
          xssPreventionInfo: { xssPreventionEnabled: true, xssPreventionRule: 'InputOnly', xssInputRule: 'sanitizeInvalid' },
        },
      },
    );
    const url = r.encodedServiceURL ?? r.serviceurl;
    if (!r.success || !r.itemId || !url) throw new AgoWriteError(200, undefined, 'ArcGIS did not create the feature service.');
    return { itemId: r.itemId, serviceUrl: stripSlash(url), name: r.name ?? args.name };
  }

  /** `.../rest/services/...` to the admin endpoint addToDefinition lives on. */
  adminUrl(serviceUrl: string): string {
    return serviceUrl.replace('/rest/services/', '/rest/admin/services/');
  }

  async addLayers(serviceUrl: string, layers: Array<Record<string, unknown>>): Promise<Array<{ id: number; name: string }>> {
    const r = await this.call<{ success?: boolean; layers?: Array<{ id: number; name: string }>; tables?: Array<{ id: number; name: string }> }>(
      `${this.adminUrl(serviceUrl)}/addToDefinition`,
      { addToDefinition: { layers: layers.filter((l) => l.type !== 'Table'), tables: layers.filter((l) => l.type === 'Table') } },
    );
    if (!r.success) throw new AgoWriteError(200, undefined, 'ArcGIS did not add the layer.');
    return [...(r.layers ?? []), ...(r.tables ?? [])];
  }

  /**
   * Put pick lists and ranges on fields. Hosted layers ignore a domain given
   * in addToDefinition, so it is set afterwards, field by field.
   */
  async setFieldDomains(serviceUrl: string, layerIndex: number, fields: Array<{ name: string; domain?: unknown }>): Promise<void> {
    const r = await this.call<{ success?: boolean }>(
      `${this.adminUrl(serviceUrl)}/${layerIndex}/updateDefinition`,
      { updateDefinition: { fields } },
      { idempotent: true },
    );
    if (!r.success) throw new AgoWriteError(200, undefined, 'ArcGIS did not set the pick lists.');
  }

  /** Add features; resolves to the new object ids, in order. */
  async addFeatures(layerUrl: string, features: unknown[]): Promise<Array<number | null>> {
    const r = await this.call<{ addResults?: Array<{ objectId?: number; success?: boolean; error?: { description?: string } }> }>(
      `${stripSlash(layerUrl)}/addFeatures`,
      { features, rollbackOnFailure: true },
    );
    const results = r.addResults ?? [];
    const failed = results.filter((x) => !x.success);
    if (failed.length > 0 || results.length !== features.length) {
      throw new AgoWriteError(200, undefined, `ArcGIS rejected ${failed.length || features.length} of ${features.length} features: ${failed[0]?.error?.description ?? 'no detail'}`);
    }
    return results.map((x) => (typeof x.objectId === 'number' ? x.objectId : null));
  }

  async deleteAllFeatures(layerUrl: string): Promise<void> {
    await this.call(`${stripSlash(layerUrl)}/deleteFeatures`, { where: '1=1', rollbackOnFailure: true }, { idempotent: true });
  }

  async addAttachment(layerUrl: string, objectId: number, file: FilePart): Promise<void> {
    const r = await this.call<{ addAttachmentResult?: { success?: boolean } }>(
      `${stripSlash(layerUrl)}/${objectId}/addAttachment`,
      {},
      { file },
    );
    if (!r.addAttachmentResult?.success) throw new AgoWriteError(200, undefined, 'ArcGIS did not accept an attachment.');
  }

  async addFileItem(args: {
    username: string;
    folderId?: string;
    type: string;
    title: string;
    description: string;
    tags: string[];
    file: FilePart;
  }): Promise<{ itemId: string }> {
    const base = `/content/users/${enc(args.username)}${args.folderId ? `/${enc(args.folderId)}` : ''}`;
    const r = await this.call<{ success?: boolean; id?: string }>(
      `${base}/addItem`,
      { type: args.type, title: args.title, description: args.description, tags: args.tags.join(',') || 'GratisGIS' },
      { file: args.file },
    );
    if (!r.success || !r.id) throw new AgoWriteError(200, undefined, 'ArcGIS did not add the file.');
    return { itemId: r.id };
  }

  /** A web map: an item whose text is the map document. */
  async addWebMapItem(args: { username: string; title: string; description: string; tags: string[]; text: string }): Promise<{ itemId: string }> {
    const r = await this.call<{ success?: boolean; id?: string }>(`/content/users/${enc(args.username)}/addItem`, {
      type: 'Web Map',
      title: args.title,
      description: args.description,
      tags: args.tags.join(',') || 'GratisGIS',
      text: args.text,
    });
    if (!r.success || !r.id) throw new AgoWriteError(200, undefined, 'ArcGIS did not add the web map.');
    return { itemId: r.id };
  }

  async createGroup(args: { title: string; description: string; access: 'private' | 'org'; tags: string[] }): Promise<{ groupId: string }> {
    const r = await this.call<{ success?: boolean; group?: { id?: string } }>('/community/createGroup', {
      title: args.title,
      description: args.description,
      access: args.access,
      tags: args.tags.join(',') || 'GratisGIS',
      isInvitationOnly: true,
    });
    const id = r.group?.id;
    if (!r.success || !id) throw new AgoWriteError(200, undefined, 'ArcGIS did not create the group.');
    return { groupId: id };
  }

  async updateGroup(groupId: string, params: Record<string, unknown>): Promise<void> {
    const r = await this.call<{ success?: boolean }>(`/community/groups/${enc(groupId)}/update`, params, { idempotent: true });
    if (!r.success) throw new AgoWriteError(200, undefined, 'ArcGIS did not update the group.');
  }

  async deleteGroup(groupId: string): Promise<void> {
    await this.call(`/community/groups/${enc(groupId)}/delete`, {}, { idempotent: true });
  }

  async groupExists(groupId: string): Promise<boolean> {
    try {
      const r = await this.call<{ id?: string }>(`/community/groups/${enc(groupId)}`, {}, { idempotent: true });
      return r.id === groupId;
    } catch (e) {
      if (e instanceof AgoTokenError) throw e;
      return false;
    }
  }

  /**
   * Share an item with the organization and with groups. Never with everyone:
   * nothing the export sends becomes public. Returns the groups ArcGIS refused.
   */
  /** Take an item out of groups. Only groups this export made are ever named. */
  async unshareItem(args: { username: string; itemId: string; groups: string[] }): Promise<void> {
    await this.call(`/content/users/${enc(args.username)}/items/${enc(args.itemId)}/unshare`, { groups: args.groups.join(',') }, { idempotent: true });
  }

  async shareItem(args: { username: string; itemId: string; org: boolean; groups: string[] }): Promise<{ notSharedWith: string[] }> {
    const r = await this.call<{ notSharedWith?: string[]; error?: unknown }>(
      `/content/users/${enc(args.username)}/items/${enc(args.itemId)}/share`,
      { everyone: false, org: args.org, groups: args.groups.join(',') },
      { idempotent: true },
    );
    return { notSharedWith: Array.isArray(r.notSharedWith) ? r.notSharedWith.map(String) : [] };
  }

  async updateFileItem(args: { username: string; itemId: string; title: string; description: string; file: FilePart }): Promise<void> {
    const r = await this.call<{ success?: boolean }>(
      `/content/users/${enc(args.username)}/items/${enc(args.itemId)}/update`,
      { title: args.title, description: args.description },
      { file: args.file, idempotent: true },
    );
    if (!r.success) throw new AgoWriteError(200, undefined, 'ArcGIS did not update the file.');
  }

  async updateItemDescription(args: { username: string; itemId: string; params: Record<string, unknown> }): Promise<void> {
    const r = await this.call<{ success?: boolean }>(
      `/content/users/${enc(args.username)}/items/${enc(args.itemId)}/update`,
      args.params,
      { idempotent: true },
    );
    if (!r.success) throw new AgoWriteError(200, undefined, 'ArcGIS did not update the item.');
  }

  async deleteItem(username: string, itemId: string): Promise<void> {
    await this.call(`/content/users/${enc(username)}/items/${enc(itemId)}/delete`, {}, { idempotent: true });
  }

  /** The item still exists and the signed-in user can see it. */
  async itemExists(itemId: string): Promise<boolean> {
    try {
      const r = await this.call<{ id?: string }>(`/content/items/${enc(itemId)}`, {}, { idempotent: true });
      return r.id === itemId;
    } catch (e) {
      if (e instanceof AgoTokenError) throw e;
      return false;
    }
  }
}

export interface PortalSelf {
  id?: string;
  name?: string;
  user?: { username?: string; role?: string; privileges?: string[]; userType?: string };
  isPortal?: boolean;
  hostedServerUrl?: string;
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function form(fields: Record<string, string>): { body: string; contentType: string } {
  return { body: new URLSearchParams(fields).toString(), contentType: 'application/x-www-form-urlencoded' };
}

/** A multipart body built in memory, which is why files are size capped upstream. */
function multipart(fields: Record<string, string>, file: FilePart): { body: Buffer; contentType: string } {
  const boundary = `----gratis${randomBytes(12).toString('hex')}`;
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${headerSafe(k)}"\r\n\r\n${v}\r\n`));
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${headerSafe(file.field)}"; filename="${headerSafe(file.fileName)}"\r\nContent-Type: ${headerSafe(file.mime) || 'application/octet-stream'}\r\n\r\n`,
    ),
    file.bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}
