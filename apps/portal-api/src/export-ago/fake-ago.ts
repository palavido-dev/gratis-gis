// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A stand-in ArcGIS Online for specs (#870). It answers the sharing and
 * feature service calls the export makes, in the reply shapes ArcGIS
 * gives (a 200 with an `error` envelope on failure, `success` flags,
 * `addResults` with object ids), and records every request so a spec can
 * assert what was sent, what was not, and where the token travelled.
 *
 * It is a model of the documented REST API, not a capture of a live org.
 * A live run is the check that the model is right; see the PR.
 */

export interface LoggedRequest {
  method: string;
  url: string;
  path: string;
  /** Form fields. File bytes are not kept. */
  params: Record<string, string>;
  fileName?: string | undefined;
  fileBytes?: number | undefined;
}

interface FakeLayer {
  def: Record<string, unknown>;
  features: Array<{ oid: number; attributes: Record<string, unknown>; geometry?: unknown }>;
  attachments: Array<{ oid: number; fileName: string; bytes: number }>;
  nextOid: number;
}

interface FakeService {
  itemId: string;
  name: string;
  layers: FakeLayer[];
}

export interface FakeAgoOptions {
  orgId?: string;
  username?: string;
  privileges?: string[] | null;
  host?: string;
  servicesHost?: string;
}

export class FakeAgo {
  readonly log: LoggedRequest[] = [];
  readonly services = new Map<string, FakeService>();
  readonly items = new Map<string, { id: string; type: string; title: string; description: string; fileBytes: number; fileName: string; text?: string; org?: boolean; groups?: string[] }>();
  readonly groups = new Map<string, { id: string; title: string; description: string; access: string }>();
  readonly orgId: string;
  readonly username: string;
  readonly privileges: string[] | null;
  readonly host: string;
  readonly servicesHost: string;
  /** Answer the next N calls with HTTP 429 and this Retry-After. */
  throttleNext = 0;
  retryAfter: string | null = '2';
  /** Answer the next call to a path containing this with an error envelope. */
  failPath: { contains: string; code: number; message: string; times: number } | null = null;
  private seq = 1;

  constructor(opts: FakeAgoOptions = {}) {
    this.orgId = opts.orgId ?? 'ORG1';
    this.username = opts.username ?? 'exporter';
    this.privileges = opts.privileges === undefined ? ['portal:user:createItem', 'portal:publisher:publishFeatures'] : opts.privileges;
    this.host = opts.host ?? 'acme.maps.arcgis.com';
    this.servicesHost = opts.servicesHost ?? 'services1.arcgis.com';
  }

  get portalUrl(): string {
    return `https://${this.host}/sharing/rest`;
  }

  /** Requests whose path contains `part`. */
  calls(part: string): LoggedRequest[] {
    return this.log.filter((r) => r.path.includes(part));
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const { params, fileName, fileBytes } = parseBody(init);
    const entry: LoggedRequest = { method, url: url.toString(), path: url.pathname, params, ...(fileName ? { fileName, fileBytes } : {}) };
    this.log.push(entry);

    if (this.throttleNext > 0) {
      this.throttleNext -= 1;
      const headers = new Headers({ 'content-type': 'application/json' });
      if (this.retryAfter) headers.set('retry-after', this.retryAfter);
      return new Response(JSON.stringify({ error: { code: 429, message: 'Too many requests' } }), { status: 429, headers });
    }
    if (this.failPath && url.pathname.includes(this.failPath.contains) && this.failPath.times > 0) {
      this.failPath.times -= 1;
      return json({ error: { code: this.failPath.code, message: this.failPath.message, details: [] } });
    }
    if (params.token !== 'tok-secret') return json({ error: { code: 498, message: 'Invalid token.' } });
    return this.route(url, method, params, fileName, fileBytes);
  };

  private route(url: URL, method: string, params: Record<string, string>, fileName?: string, fileBytes?: number): Response {
    const p = url.pathname;
    if (p.endsWith('/sharing/rest/portals/self')) {
      return json({
        id: this.orgId,
        name: 'Acme',
        user: { username: this.username, role: 'org_publisher', ...(this.privileges ? { privileges: this.privileges } : {}) },
      });
    }
    if (p.endsWith('/portals/self/servers')) {
      return json({ servers: [{ url: `https://${this.servicesHost}/${this.orgId}/arcgis/rest/services`, isHosted: true }] });
    }
    const create = p.match(/\/content\/users\/([^/]+)(?:\/[^/]+)?\/createService$/);
    if (create && method === 'POST') {
      const cp = JSON.parse(params.createParameters ?? '{}') as { name?: string };
      const itemId = `svc${String(this.seq++).padStart(4, '0')}`;
      const name = cp.name ?? 'Service';
      this.services.set(itemId, { itemId, name, layers: [] });
      const serviceurl = `https://${this.servicesHost}/${this.orgId}/arcgis/rest/services/${name}/FeatureServer`;
      this.items.set(itemId, { id: itemId, type: 'Feature Service', title: name, description: '', fileBytes: 0, fileName: '' });
      return json({ success: true, itemId, name, encodedServiceURL: serviceurl, serviceurl, type: 'Feature Service' });
    }
    const admin = p.match(/\/rest\/admin\/services\/([^/]+)\/FeatureServer\/addToDefinition$/);
    if (admin) {
      const svc = [...this.services.values()].find((s) => s.name === admin[1]);
      if (!svc) return json({ error: { code: 404, message: 'Service not found' } });
      const def = JSON.parse(params.addToDefinition ?? '{}') as { layers?: Array<Record<string, unknown>>; tables?: Array<Record<string, unknown>> };
      const out: Array<{ id: number; name: string }> = [];
      for (const d of [...(def.layers ?? []), ...(def.tables ?? [])]) {
        svc.layers.push({ def: d, features: [], attachments: [], nextOid: 1 });
        out.push({ id: svc.layers.length - 1, name: String(d.name) });
      }
      return json({ success: true, layers: out.slice(0, (def.layers ?? []).length), tables: out.slice((def.layers ?? []).length) });
    }
    const upd = p.match(/\/rest\/admin\/services\/([^/]+)\/FeatureServer\/(\d+)\/updateDefinition$/);
    if (upd) {
      const svc = [...this.services.values()].find((s) => s.name === upd[1]);
      const layer = svc?.layers[Number(upd[2])];
      if (!svc || !layer) return json({ error: { code: 404, message: 'Layer not found' } });
      const def = JSON.parse(params.updateDefinition ?? '{}') as { fields?: Array<{ name: string; domain?: unknown }> };
      const fields = (layer.def.fields ?? []) as Array<{ name: string; domain?: unknown }>;
      for (const f of def.fields ?? []) {
        const target = fields.find((x) => x.name === f.name);
        if (target && f.domain) target.domain = f.domain;
      }
      return json({ success: true });
    }
    const layerCall = p.match(/\/rest\/services\/([^/]+)\/FeatureServer\/(\d+)\/(addFeatures|deleteFeatures|(\d+)\/addAttachment)$/);
    if (layerCall) {
      const svc = [...this.services.values()].find((s) => s.name === layerCall[1]);
      const layer = svc?.layers[Number(layerCall[2])];
      if (!svc || !layer) return json({ error: { code: 400, message: 'Layer not found' } });
      if (layerCall[3] === 'addFeatures') {
        const feats = JSON.parse(params.features ?? '[]') as Array<{ attributes: Record<string, unknown>; geometry?: unknown }>;
        const addResults = feats.map((f) => {
          const oid = layer.nextOid++;
          layer.features.push({ oid, attributes: f.attributes, ...(f.geometry ? { geometry: f.geometry } : {}) });
          return { objectId: oid, success: true };
        });
        return json({ addResults });
      }
      if (layerCall[3] === 'deleteFeatures') {
        const n = layer.features.length;
        layer.features = [];
        layer.attachments = [];
        return json({ success: true, deleted: n });
      }
      layer.attachments.push({ oid: Number(layerCall[4]), fileName: fileName ?? '', bytes: fileBytes ?? 0 });
      return json({ addAttachmentResult: { objectId: layer.attachments.length, success: true } });
    }
    const add = p.match(/\/content\/users\/([^/]+)(?:\/[^/]+)?\/addItem$/);
    if (add) {
      const id = `itm${String(this.seq++).padStart(4, '0')}`;
      this.items.set(id, { id, type: params.type ?? '', title: params.title ?? '', description: params.description ?? '', fileBytes: fileBytes ?? 0, fileName: fileName ?? '', ...(params.text !== undefined ? { text: params.text } : {}) });
      return json({ success: true, id });
    }
    const update = p.match(/\/content\/users\/([^/]+)\/items\/([^/]+)\/update$/);
    if (update) {
      const it = this.items.get(update[2]!);
      if (!it) return json({ error: { code: 400, message: 'Item does not exist' } });
      if (params.title) it.title = params.title;
      if (params.text !== undefined) it.text = params.text;
      if (fileBytes !== undefined) {
        it.fileBytes = fileBytes;
        it.fileName = fileName ?? it.fileName;
      }
      return json({ success: true, id: it.id });
    }
    const share = p.match(/\/content\/users\/([^/]+)\/items\/([^/]+)\/share$/);
    if (share) {
      const it = this.items.get(share[2]!);
      if (!it) return json({ error: { code: 400, message: 'Item does not exist' } });
      if (params.everyone === 'true') return json({ error: { code: 403, message: 'Sharing with everyone is not allowed here.' } });
      const wanted = (params.groups ?? '').split(',').filter(Boolean);
      const ok = wanted.filter((g) => this.groups.has(g));
      it.org = params.org === 'true';
      it.groups = ok;
      return json({ itemId: it.id, notSharedWith: wanted.filter((g) => !this.groups.has(g)) });
    }
    const unshare = p.match(/\/content\/users\/([^/]+)\/items\/([^/]+)\/unshare$/);
    if (unshare) {
      const it = this.items.get(unshare[2]!);
      if (!it) return json({ error: { code: 400, message: 'Item does not exist' } });
      const gone = (params.groups ?? '').split(',').filter(Boolean);
      it.groups = (it.groups ?? []).filter((g) => !gone.includes(g));
      return json({ itemId: it.id, notUnsharedFrom: [] });
    }
    if (p.endsWith('/community/createGroup')) {
      const id = `grp${String(this.seq++).padStart(4, '0')}`;
      this.groups.set(id, { id, title: params.title ?? '', description: params.description ?? '', access: params.access ?? 'private' });
      return json({ success: true, group: { id, title: params.title ?? '' } });
    }
    const grp = p.match(/\/community\/groups\/([^/]+)(?:\/(update|delete))?$/);
    if (grp) {
      const g = this.groups.get(grp[1]!);
      if (!g) return json({ error: { code: 400, message: 'Group does not exist or is inaccessible.' } });
      if (grp[2] === 'delete') {
        this.groups.delete(g.id);
        return json({ success: true, groupId: g.id });
      }
      if (grp[2] === 'update') {
        if (params.title) g.title = params.title;
        if (params.description !== undefined) g.description = params.description;
        if (params.access) g.access = params.access;
        return json({ success: true, groupId: g.id });
      }
      return json({ id: g.id, title: g.title });
    }
    const del = p.match(/\/content\/users\/([^/]+)\/items\/([^/]+)\/delete$/);
    if (del) {
      this.items.delete(del[2]!);
      this.services.delete(del[2]!);
      return json({ success: true, itemId: del[2] });
    }
    const item = p.match(/\/content\/items\/([^/]+)$/);
    if (item) {
      const it = this.items.get(item[1]!);
      return it ? json({ id: it.id, title: it.title }) : json({ error: { code: 400, message: 'Item does not exist or is inaccessible.' } });
    }
    return json({ error: { code: 404, message: `Unhandled ${method} ${p}` } });
  }
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function parseBody(init?: RequestInit): { params: Record<string, string>; fileName?: string | undefined; fileBytes?: number | undefined } {
  const body = init?.body;
  const headers = new Headers(init?.headers);
  const ct = headers.get('content-type') ?? '';
  if (typeof body === 'string') return { params: Object.fromEntries(new URLSearchParams(body)) };
  if (body && ct.startsWith('multipart/form-data')) {
    const boundary = ct.split('boundary=')[1]!;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body as Uint8Array);
    const text = buf.toString('latin1');
    const params: Record<string, string> = {};
    let fileName: string | undefined;
    let fileBytes: number | undefined;
    for (const part of text.split(`--${boundary}`)) {
      const m = part.match(/^\r\nContent-Disposition: form-data; name="([^"]+)"(?:; filename="([^"]*)")?\r\n(?:Content-Type: [^\r\n]*\r\n)?\r\n([\s\S]*)\r\n$/);
      if (!m) continue;
      if (m[2] !== undefined) {
        fileName = m[2];
        fileBytes = Buffer.byteLength(m[3]!, 'latin1');
      } else params[m[1]!] = m[3]!;
    }
    return { params, ...(fileName ? { fileName, fileBytes } : {}) };
  }
  return { params: {} };
}
