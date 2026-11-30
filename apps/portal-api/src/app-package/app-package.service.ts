// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import type { ItemType, Prisma } from '@prisma/client';
import {
  APP_PACKAGE_FORMAT,
  APP_PACKAGE_MAX_IMAGE_BYTES,
  APP_PACKAGE_MAX_IMAGE_TOTAL_BYTES,
  APP_PACKAGE_VERSION,
  isCustomAppItem,
  migrateCustomAppData,
  readCustomAppData,
  type AppPackage,
  type AppPackageCandidate,
  type AppPackageChoice,
  type AppPackageDependency,
  type AppPackageImage,
  type AppPackageImportResult,
  type AppPackageLayer,
  type AppPackageLayerCheck,
  type AppPackagePreview,
  type CustomAppData,
} from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { hasCapability } from '../auth/capabilities.js';
import { isUuidShape } from '../common/uuid-shape.js';
import { ItemsService } from '../items/items.service.js';
import { referenceKey, referencedItemIds } from '../items/item-references.js';
import { ArchiveError } from '../org-archive/archive-format.js';
import { checkImportedItem, cleanImportedItemData } from '../org-archive/archive-item-check.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { collectFieldsBySource } from './app-package-fields.js';
import { PACKAGE_IMAGE_MIME_TYPES, parseAppPackage, parseDependency } from './app-package-parse.js';
import { rewriteAppForImport, wrap, type ResolvedDependency } from './app-package-rewrite.js';
import { sanitizeAppValue, sanitizeNotes } from './app-package-sanitize.js';

/**
 * Export and import of custom apps and app templates (#856).
 *
 * Export reads the app as the caller may read it, and every item it
 * depends on only as the caller may read it: an item the caller cannot
 * open is listed by id and nothing else. The file never carries feature
 * data, a credential, or anything about a person (app-package-sanitize).
 *
 * Import always creates a NEW item, through ItemsService.create, so the
 * ordinary rules apply to it: the caller needs the contributor role, and
 * every item the new app refers to must be readable by them.
 */

const CANDIDATE_LIMIT = 100;

type ItemRow = {
  id: string;
  type: string;
  title: string;
  description?: string | null;
  tags?: string[];
  data: unknown;
  orgId: string;
};

function rec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The app inside an app or a template item, or null. */
export function customAppOf(item: { type: string; data?: unknown }): CustomAppData | null {
  if (item.type === 'app_template') {
    const d = rec(item.data);
    if (d && Array.isArray(d.pages)) return d as unknown as CustomAppData;
    return readCustomAppData({ type: 'web_app', data: item.data });
  }
  return isCustomAppItem(item) ? readCustomAppData(item) : null;
}

/** Layers of a data layer item with their field names and types. */
export function layersOfItem(item: { title: string; data: unknown }): AppPackageLayer[] | undefined {
  const d = rec(item.data);
  if (!d) return undefined;
  if (Array.isArray(d.layers)) {
    return d.layers.filter((l) => rec(l)).map((l) => {
      const lo = l as Record<string, unknown>;
      const id = typeof lo.id === 'string' ? lo.id : '';
      const label =
        typeof lo.label === 'string' && lo.label
          ? lo.label
          : typeof lo.name === 'string' && lo.name
            ? lo.name
            : id;
      return { key: id, label, fields: fieldsOf(lo.fields) };
    });
  }
  if (Array.isArray(d.fields)) {
    return [{ key: 'default', label: item.title, fields: fieldsOf(d.fields) }];
  }
  return undefined;
}

function fieldsOf(v: unknown): Array<{ name: string; type: string }> {
  if (!Array.isArray(v)) return [];
  const out: Array<{ name: string; type: string }> = [];
  for (const f of v) {
    const o = rec(f);
    if (o && typeof o.name === 'string') {
      out.push({ name: o.name, type: typeof o.type === 'string' ? o.type : 'string' });
    }
  }
  return out;
}

/** Match the layers an app used against the layers of a candidate item. */
export function checkLayers(
  dep: Pick<AppPackageDependency, 'layers' | 'fieldsUsed'>,
  target: AppPackageLayer[] | undefined,
): AppPackageLayerCheck[] {
  const used = dep.fieldsUsed ?? [];
  if (!target) {
    // An item type with no layer list: nothing to match.
    return used.map((u) => ({
      layerKey: u.layerKey,
      matchedLayerKey: u.layerKey,
      matchedLayerLabel: null,
      missingFields: [],
    }));
  }
  return used.map((u) => {
    const from = dep.layers?.find((l) => l.key === u.layerKey);
    const match =
      target.find((l) => l.key === u.layerKey) ??
      (from
        ? target.find((l) => l.label.toLowerCase() === from.label.toLowerCase())
        : undefined);
    if (!match) {
      return { layerKey: u.layerKey, matchedLayerKey: null, matchedLayerLabel: null, missingFields: [] };
    }
    const have = new Set(match.fields.map((f) => f.name));
    const haveLower = new Set(match.fields.map((f) => f.name.toLowerCase()));
    return {
      layerKey: u.layerKey,
      matchedLayerKey: match.key,
      matchedLayerLabel: match.label,
      missingFields: u.fields.filter((f) => !have.has(f) && !haveLower.has(f.toLowerCase())),
    };
  });
}

/**
 * The most an export may weigh. An import sends the file in one JSON
 * body, which the API caps at 10 MB, so a larger file could be made but
 * never imported.
 */
export const APP_PACKAGE_MAX_FILE_BYTES = 9.5 * 1024 * 1024;

/**
 * Make the finished package small enough to import. Images go first,
 * largest first, each named in a note; if it is still too big with no
 * images the export is refused, because the file could not be imported.
 */
export function fitPackageToLimit(pkg: AppPackage, maxBytes: number): AppPackage {
  const size = (p: AppPackage): number => Buffer.byteLength(JSON.stringify(p));
  if (size(pkg) <= maxBytes) return pkg;
  let cur: AppPackage = { ...pkg, notes: [...(pkg.notes ?? [])] };
  const images = [...(cur.images ?? [])].sort((a, b) => b.sizeBytes - a.sizeBytes);
  while (images.length > 0 && size(cur) > maxBytes) {
    const drop = images.shift()!;
    const title = cur.dependencies.find((d) => d.id === drop.id)?.title || drop.fileName;
    cur = {
      ...cur,
      ...(images.length > 0 ? { images: [...images] } : {}),
      dependencies: cur.dependencies.map((d) => {
        if (d.id !== drop.id) return d;
        const { included: _i, ...rest } = d;
        void _i;
        return rest;
      }),
      notes: [...(cur.notes ?? []), `The image "${title}" was left out so the file stays small enough to import.`],
    };
    if (images.length === 0) delete cur.images;
  }
  if (size(cur) > maxBytes) {
    throw new BadRequestException(
      'This app is too large to export as one file that can be imported (the limit is about 9.5 MB, and images are already left out). Remove unused pages or widgets and try again.',
    );
  }
  return cur;
}

function slug(title: string): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'app';
}

async function readCapped(stream: AsyncIterable<Buffer | string>, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of stream) {
    const b = typeof c === 'string' ? Buffer.from(c) : c;
    n += b.length;
    if (n > max) return null;
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

@Injectable()
export class AppPackageService {
  private readonly log = new Logger(AppPackageService.name);

  constructor(
    private readonly items: ItemsService,
    private readonly storage: StorageService,
  ) {}

  // ------------------------------------------------------------------ export

  async exportPackage(
    user: AuthUser,
    id: string,
    opts: { includeImages: boolean },
  ): Promise<{ fileName: string; body: string }> {
    // Read access is the whole permission: get() answers 404 for an item
    // the caller cannot see.
    const item = (await this.items.get(user, id)) as unknown as ItemRow;
    const custom = customAppOf(item);
    if (!custom) {
      throw new BadRequestException('Only a custom app or an app template can be exported.');
    }
    const kind = item.type === 'app_template' ? 'template' : 'app';
    const notes: string[] = [];

    const cleaned = sanitizeAppValue(custom);
    const app = cleaned.value as CustomAppData;
    notes.push(...sanitizeNotes(cleaned.report));

    // What the app reads, by layer, so an import can check fields.
    const migrated = migrateCustomAppData(JSON.parse(JSON.stringify(app)) as CustomAppData);
    const fieldsBySource = collectFieldsBySource(migrated);
    const usedByItem = new Map<string, Map<string, Set<string>>>();
    for (const s of migrated.sources ?? []) {
      const itemId = referenceKey(s.layer?.dataLayerId ?? '');
      if (!itemId) continue;
      let layers = usedByItem.get(itemId);
      if (!layers) {
        layers = new Map();
        usedByItem.set(itemId, layers);
      }
      let set = layers.get(s.layer.layerKey);
      if (!set) {
        set = new Set();
        layers.set(s.layer.layerKey, set);
      }
      for (const f of fieldsBySource.get(s.id) ?? []) set.add(f);
    }

    const refs = referencedItemIds({ type: 'web_app', data: wrap(app) });
    const unreadable = await this.items.unreadableItemIds(user, refs);

    const dependencies: AppPackageDependency[] = [];
    const images: AppPackageImage[] = [];
    let theme: AppPackage['theme'];
    let imageBytes = 0;

    for (const ref of refs) {
      const depId = referenceKey(ref);
      if (!isUuidShape(depId)) continue;
      if (unreadable.has(ref) || unreadable.has(depId)) {
        dependencies.push({ id: depId, type: 'unknown', title: '', unavailable: true });
        continue;
      }
      const dep = (await this.items.get(user, depId)) as unknown as ItemRow;
      const entry: AppPackageDependency = { id: depId, type: dep.type, title: dep.title };
      if (dep.type === 'data_layer') {
        const layers = layersOfItem(dep);
        if (layers) entry.layers = layers;
      }
      const used = usedByItem.get(depId);
      if (used) {
        entry.fieldsUsed = [...used].map(([layerKey, fields]) => ({ layerKey, fields: [...fields] }));
      }

      if (dep.type === 'theme' && referenceKey(String(app.themePresetId ?? '')) === depId) {
        const t = sanitizeAppValue(dep.data);
        const data = rec(t.value);
        if (data) {
          theme = {
            id: depId,
            title: dep.title,
            ...(dep.description ? { description: dep.description } : {}),
            data,
          };
          entry.included = true;
          notes.push(...sanitizeNotes(t.report));
        }
      }

      if (dep.type === 'file' && opts.includeImages) {
        const fd = rec(dep.data);
        const key = typeof fd?.storageKey === 'string' ? fd.storageKey : '';
        const mime = typeof fd?.mimeType === 'string' ? fd.mimeType : '';
        const declared = typeof fd?.sizeBytes === 'number' ? fd.sizeBytes : 0;
        if (key && PACKAGE_IMAGE_MIME_TYPES.has(mime)) {
          if (declared > APP_PACKAGE_MAX_IMAGE_BYTES) {
            notes.push(`The image "${dep.title}" is over 2 MB and was left out.`);
          } else if (imageBytes + declared > APP_PACKAGE_MAX_IMAGE_TOTAL_BYTES) {
            notes.push(`The image "${dep.title}" was left out: the images in one file add up to at most 6 MB.`);
          } else {
            try {
              const res = await this.storage.streamObject(key, orgOwner(dep.orgId));
              const bytes = await readCapped(
                res.body as unknown as AsyncIterable<Buffer>,
                APP_PACKAGE_MAX_IMAGE_BYTES,
              );
              if (!bytes) {
                notes.push(`The image "${dep.title}" is over 2 MB and was left out.`);
              } else if (imageBytes + bytes.length > APP_PACKAGE_MAX_IMAGE_TOTAL_BYTES) {
                notes.push(`The image "${dep.title}" was left out: the images in one file add up to at most 6 MB.`);
              } else {
                imageBytes += bytes.length;
                images.push({
                  id: depId,
                  fileName: typeof fd?.fileName === 'string' && fd.fileName ? fd.fileName : dep.title,
                  mimeType: mime,
                  sizeBytes: bytes.length,
                  data: bytes.toString('base64'),
                });
                entry.included = true;
              }
            } catch (err) {
              this.log.warn(`app export: could not read image ${depId}: ${err instanceof Error ? err.message : err}`);
              notes.push(`The image "${dep.title}" could not be read and was left out.`);
            }
          }
        } else if (key) {
          notes.push(`The file "${dep.title}" is not a PNG, JPEG, GIF or WebP picture and was left out.`);
        }
      }
      dependencies.push(entry);
    }

    const pkg: AppPackage = {
      format: APP_PACKAGE_FORMAT,
      formatVersion: APP_PACKAGE_VERSION,
      exportedAt: new Date().toISOString(),
      kind,
      title: item.title,
      ...(item.description ? { description: item.description } : {}),
      ...(item.tags && item.tags.length > 0 ? { tags: item.tags } : {}),
      app,
      dependencies,
      ...(theme ? { theme } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(notes.length > 0 ? { notes } : {}),
    };
    // Last pass over the finished file, so nothing the above assembled
    // (a theme, a dependency title) carries a credential or a person.
    const fitted = fitPackageToLimit(sanitizeAppValue(pkg).value as AppPackage, APP_PACKAGE_MAX_FILE_BYTES);
    return { fileName: `${slug(item.title)}.gratisgis-app.json`, body: JSON.stringify(fitted) };
  }

  // ------------------------------------------------------------------ import

  private assertCanCreate(user: AuthUser): void {
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException('Importing an app requires the contributor or admin role.');
    }
  }

  /**
   * Items the caller can read of one type, for picking a match. Items
   * with the dependency's own title come first, found by a search so
   * they are found however many items of the type there are, then the
   * most recent items fill the list.
   */
  private async candidatesFor(user: AuthUser, dep: AppPackageDependency): Promise<AppPackageCandidate[]> {
    if (dep.unavailable || !/^[a-z_]+$/.test(dep.type) || dep.type === 'unknown') return [];
    const type = dep.type as ItemType;
    const want = dep.title.trim().toLowerCase();
    type Row = { id: string; title: string };
    const run = async (q?: string): Promise<Row[]> => {
      try {
        return (await this.items.list(user, {
          type,
          lite: true,
          limit: CANDIDATE_LIMIT,
          ...(q ? { q } : {}),
        })) as Row[];
      } catch {
        return [];
      }
    };
    const searched = want ? (await run(dep.title.trim())).filter((r) => r.title.trim().toLowerCase() === want) : [];
    const seen = new Set(searched.map((r) => r.id));
    const rest = (await run()).filter((r) => !seen.has(r.id) && r.title.trim().toLowerCase() !== want);
    return [...searched, ...rest].map((r) => ({ id: r.id, title: r.title }));
  }

  /** Field check of one dependency against one item the caller picked. */
  async checkCandidate(
    user: AuthUser,
    rawDep: unknown,
    itemId: string,
  ): Promise<{ check: AppPackageLayerCheck[]; layers: AppPackageLayer[] }> {
    this.assertCanCreate(user);
    const dep = parseDependency(rawDep);
    if (!isUuidShape(itemId)) throw new BadRequestException('That item was not found.');
    const item = (await this.items.get(user, itemId)) as unknown as ItemRow;
    if (item.type !== dep.type) {
      throw new BadRequestException(`That item is a ${item.type}, and the app needs a ${dep.type}.`);
    }
    const layers = layersOfItem(item) ?? [];
    return { check: checkLayers(dep, layers.length > 0 ? layers : undefined), layers };
  }

  async preview(user: AuthUser, raw: unknown): Promise<AppPackagePreview> {
    this.assertCanCreate(user);
    const pkg = parseAppPackage(raw);
    const deps: AppPackagePreview['dependencies'] = [];
    for (const dep of pkg.dependencies) {
      const candidates = await this.candidatesFor(user, dep);
      const carried = this.carries(pkg, dep);
      const suggested =
        candidates.length > 0 && candidates[0]!.title.trim().toLowerCase() === dep.title.trim().toLowerCase()
          ? candidates[0]!
          : null;
      let defaultChoice: AppPackageChoice = { action: 'skip' };
      if (suggested) defaultChoice = { action: 'use', itemId: suggested.id };
      else if (carried) defaultChoice = { action: 'create' };
      if (suggested && dep.layers) {
        const item = (await this.items.get(user, suggested.id)) as unknown as ItemRow;
        suggested.check = checkLayers(dep, layersOfItem(item));
      }
      deps.push({ ...dep, defaultChoice, candidates });
    }
    return {
      kind: pkg.kind,
      title: pkg.title,
      formatVersion: pkg.formatVersion,
      dependencies: deps,
      notes: pkg.notes ?? [],
    };
  }

  /** True when the package carries the bytes or data to create this dependency. */
  private carries(pkg: AppPackage, dep: AppPackageDependency): boolean {
    if (dep.type === 'theme') return pkg.theme?.id === dep.id;
    if (dep.type === 'file') return (pkg.images ?? []).some((i) => i.id === dep.id);
    return false;
  }

  async importPackage(
    user: AuthUser,
    raw: unknown,
    body: { choices?: Record<string, unknown>; title?: string },
  ): Promise<AppPackageImportResult> {
    this.assertCanCreate(user);
    const pkg = parseAppPackage(raw);
    const choicesRaw = body.choices ?? {};
    const warnings: string[] = [];
    const createdItemIds: string[] = [];
    const uploadedKeys = new Set<string>();
    const createdFiles = new Map<string, { newId: string; url: string; fileName: string }>();
    const resolved = new Map<string, ResolvedDependency>();

    try {
      // Decide every dependency before anything is written.
      const plan: Array<{ dep: AppPackageDependency; choice: AppPackageChoice; item?: ItemRow }> = [];
      for (const dep of pkg.dependencies) {
        const choice = await this.choiceFor(user, pkg, dep, choicesRaw[dep.id]);
        if (choice.action === 'use') {
          const item = (await this.items.get(user, choice.itemId)) as unknown as ItemRow;
          if (item.type !== dep.type) {
            throw new BadRequestException(
              `"${item.title}" is a ${item.type}, and the app needs a ${dep.type} for "${dep.title}".`,
            );
          }
          plan.push({ dep, choice, item });
        } else {
          plan.push({ dep, choice });
        }
      }

      // Things the package carries come first, so the app can name them.
      for (const { dep, choice } of plan) {
        if (choice.action !== 'create') continue;
        if (dep.type === 'theme' && pkg.theme?.id === dep.id) {
          const t = await this.items.create(user, {
            type: 'theme',
            title: pkg.theme.title,
            ...(pkg.theme.description ? { description: pkg.theme.description } : {}),
            data: sanitizeAppValue(pkg.theme.data).value as Prisma.InputJsonValue,
            access: 'private',
          });
          createdItemIds.push(t.id);
          resolved.set(dep.id, { newId: t.id });
        } else if (dep.type === 'file') {
          const img = (pkg.images ?? []).find((i) => i.id === dep.id);
          if (!img) throw new BadRequestException(`The file has no image for "${dep.title}".`);
          const bytes = Buffer.from(img.data, 'base64');
          const up = await this.storage.uploadBuffer('item-file', { orgId: user.orgId }, bytes, img.mimeType);
          uploadedKeys.add(up.key);
          let f: { id: string };
          try {
            f = await this.items.create(user, {
            type: 'file',
            title: dep.title || img.fileName,
            data: {
              version: 1,
              storageKey: up.key,
              storageUrl: up.publicUrl,
              fileName: img.fileName,
              mimeType: img.mimeType,
              sizeBytes: img.sizeBytes,
              uploadedAt: new Date().toISOString(),
            } as Prisma.InputJsonValue,
            access: 'private',
          });
          } catch (err) {
            // The upload never became an item, so nothing else would remove it.
            await this.storage.deleteObject(up.key, orgOwner(user.orgId)).catch(() => undefined);
            throw err;
          }
          createdItemIds.push(f.id);
          resolved.set(dep.id, { newId: f.id });
          createdFiles.set(dep.id, { newId: f.id, url: up.publicUrl, fileName: img.fileName });
        } else {
          throw new BadRequestException(`"${dep.title}" cannot be created from this file.`);
        }
      }

      for (const { dep, choice, item } of plan) {
        if (choice.action === 'skip') {
          resolved.set(dep.id, { newId: null });
        } else if (choice.action === 'use' && item) {
          const target = layersOfItem(item);
          let layerKeys: Map<string, string | null> | undefined;
          if (dep.layers || dep.fieldsUsed) {
            layerKeys = new Map();
            const overrides = choice.layerKeys ?? {};
            const check = checkLayers(dep, target);
            for (const c of check) {
              const forced = overrides[c.layerKey];
              if (forced !== undefined) {
                if (!target?.some((l) => l.key === forced)) {
                  throw new BadRequestException(`"${item.title}" has no layer "${forced}".`);
                }
                layerKeys.set(c.layerKey, forced);
              } else {
                layerKeys.set(c.layerKey, c.matchedLayerKey);
              }
            }
            // Layers the app uses that carry no field list: match by the same rule.
            for (const l of dep.layers ?? []) {
              if (!layerKeys.has(l.key)) {
                const m = target?.find((t) => t.key === l.key) ?? target?.find((t) => t.label.toLowerCase() === l.label.toLowerCase());
                layerKeys.set(l.key, m ? m.key : null);
              }
            }
            for (const c of check) {
              if (c.matchedLayerKey !== null && c.missingFields.length > 0) {
                const key = overrides[c.layerKey];
                const missing =
                  key !== undefined
                    ? this.missingFor(dep, c.layerKey, target, key)
                    : c.missingFields;
                if (missing.length > 0) {
                  warnings.push(
                    `"${item.title}" has no field ${missing.map((m) => `"${m}"`).join(', ')} that the app reads. Widgets that use it need a fix.`,
                  );
                }
              }
            }
          }
          resolved.set(dep.id, { newId: item.id, ...(layerKeys ? { layerKeys } : {}) });
        }
      }

      // The app.
      let app: CustomAppData;
      try {
        // A file is not trusted to be clean: take credentials out again
        // before anything of it is kept.
        app = migrateCustomAppData(sanitizeAppValue(pkg.app).value as CustomAppData);
      } catch {
        throw new BadRequestException('The app in the file could not be read.');
      }
      const titles = new Map(pkg.dependencies.map((d) => [d.id, d.title]));
      const rewritten = rewriteAppForImport(app, resolved, {
        createdFiles,
        labelFor: (_sid, dataLayerId) => titles.get(referenceKey(dataLayerId)) || 'a layer',
      });
      for (const s of rewritten.removedSources) {
        warnings.push(`Widgets that read "${s.label}" show "Needs a source" until you pick a layer for them.`);
      }
      const clean = rewritten.app;
      const type: ItemType = pkg.kind === 'template' ? 'app_template' : 'web_app';
      const title = (body.title ?? pkg.title).trim().slice(0, 300) || pkg.title;
      const raw0 = pkg.kind === 'template' ? clean : wrap(clean);
      const cleaned = cleanImportedItemData({ type, data: raw0 }, uploadedKeys);
      try {
        await checkImportedItem({ type, title, data: cleaned.data });
      } catch (err) {
        if (err instanceof ArchiveError) throw new BadRequestException(err.message);
        throw err;
      }
      const created = await this.items.create(user, {
        type,
        title,
        ...(pkg.description ? { description: pkg.description } : {}),
        ...(pkg.tags ? { tags: pkg.tags } : {}),
        data: cleaned.data,
        access: 'private',
      });
      if (createdItemIds.length > 0) {
        warnings.push('Images and the theme made for this app are private. Share them as you share the app.');
      }
      return { id: created.id, kind: pkg.kind, createdItemIds, warnings };
    } catch (err) {
      await this.undo(user, createdItemIds);
      throw err;
    }
  }

  private missingFor(
    dep: AppPackageDependency,
    layerKey: string,
    target: AppPackageLayer[] | undefined,
    targetKey: string,
  ): string[] {
    const used = dep.fieldsUsed?.find((u) => u.layerKey === layerKey)?.fields ?? [];
    const have = new Set((target?.find((l) => l.key === targetKey)?.fields ?? []).map((f) => f.name.toLowerCase()));
    return used.filter((f) => !have.has(f.toLowerCase()));
  }

  private async choiceFor(
    user: AuthUser,
    pkg: AppPackage,
    dep: AppPackageDependency,
    given: unknown,
  ): Promise<AppPackageChoice> {
    if (given === undefined) {
      // Nothing is matched for the caller: an item is used only when it
      // is named. The preview shows the suggested match, and a client
      // sends it back as a choice.
      return this.carries(pkg, dep) ? { action: 'create' } : { action: 'skip' };
    }
    const o = rec(given);
    if (!o) throw new BadRequestException(`The choice for "${dep.title}" is not valid.`);
    if (o.action === 'skip') return { action: 'skip' };
    if (o.action === 'create') {
      if (!this.carries(pkg, dep)) {
        throw new BadRequestException(`The file does not carry "${dep.title}", so it cannot be created.`);
      }
      return { action: 'create' };
    }
    if (o.action === 'use') {
      if (typeof o.itemId !== 'string' || !isUuidShape(o.itemId)) {
        throw new BadRequestException(`Pick an item for "${dep.title}".`);
      }
      let layerKeys: Record<string, string> | undefined;
      if (o.layerKeys !== undefined) {
        const lk = rec(o.layerKeys);
        if (!lk || !Object.values(lk).every((v) => typeof v === 'string')) {
          throw new BadRequestException(`The layer choices for "${dep.title}" are not valid.`);
        }
        layerKeys = lk as Record<string, string>;
      }
      return { action: 'use', itemId: o.itemId.toLowerCase(), ...(layerKeys ? { layerKeys } : {}) };
    }
    throw new BadRequestException(`The choice for "${dep.title}" is not valid.`);
  }

  /** Remove what a failed import made. Best effort. */
  private async undo(user: AuthUser, ids: string[]): Promise<void> {
    for (const id of ids) {
      try {
        await this.items.remove(user, id);
        await this.items.purge(user, id);
      } catch (err) {
        this.log.warn(`app import: could not remove ${id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
}


