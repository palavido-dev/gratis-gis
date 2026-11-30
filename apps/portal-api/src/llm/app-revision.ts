// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  migrateCustomAppData,
  type CustomAppData,
  type CustomWidget,
  type ViewerData,
  type ViewerTool,
  type WebAppData,
} from '@gratis-gis/shared-types';

import { customWidgetsFor, viewerToolFor } from './build-app.js';
import {
  APP_WIDGETS,
  MAX_NOT_DONE,
  UnusablePlanError,
  asRecord,
  extractJsonObject,
  text,
  type AppWidget,
  type PlanNote,
} from './build-plan.js';
import type { RevisionChange } from './revision-plan.js';
import { REVISION_VERSION } from './revision-plan.js';

const WIDGET_SET: ReadonlySet<string> = new Set(APP_WIDGETS);
/** Widgets the plain viewer has as tools. */
const VIEWER_KINDS: ReadonlySet<AppWidget> = new Set(
  APP_WIDGETS.filter((kind) => viewerToolFor(kind) !== undefined),
);
/** Widgets that can be added to a custom app without a layer of their own. */
const CUSTOM_ADDABLE: ReadonlySet<AppWidget> = new Set<AppWidget>([
  'whats-here',
  'search',
  'basemap-gallery',
  'print',
  'layer-list',
  'legend',
]);

export interface AppRevision {
  version: typeof REVISION_VERSION;
  summary: string;
  title: string | null;
  add: AppWidget[];
  remove: AppWidget[];
  notDone: PlanNote[];
}

function readKinds(value: unknown, notes: PlanNote[]): AppWidget[] {
  if (value === undefined || value === null) return [];
  const out: AppWidget[] = [];
  for (const entry of Array.isArray(value) ? value.slice(0, 16) : []) {
    const name = text(asRecord(entry)?.kind ?? entry, 24);
    if (!WIDGET_SET.has(name)) {
      notes.push({
        source: 'server',
        text: `A change named an app widget "${name}", which is not one of ${APP_WIDGETS.join(', ')}. It was left out.`,
      });
      continue;
    }
    if (!out.includes(name as AppWidget)) out.push(name as AppWidget);
  }
  return out;
}

export function parseAppRevision(raw: string): AppRevision {
  const root = asRecord(extractJsonObject(raw));
  if (!root) throw new UnusablePlanError('The model did not return a change.');
  const notes: PlanNote[] = [];
  const add = readKinds(root.add, notes);
  const remove = readKinds(root.remove, notes).filter((kind) => !add.includes(kind));
  const modelNotes: PlanNote[] = [];
  for (const entry of Array.isArray(root.notDone) ? root.notDone.slice(0, MAX_NOT_DONE) : []) {
    const line = typeof entry === 'string' ? text(entry, 200) : '';
    if (line) modelNotes.push({ source: 'model', text: line });
  }
  return {
    version: REVISION_VERSION,
    summary: text(root.summary, 400),
    title: text(root.title, 120) || null,
    add,
    remove,
    notDone: [...notes, ...modelNotes].slice(0, 16),
  };
}

export function toWireAppRevision(revision: AppRevision): Record<string, unknown> {
  return {
    version: revision.version,
    summary: revision.summary,
    title: revision.title,
    add: revision.add,
    remove: revision.remove,
    notDone: revision.notDone.filter((note) => note.source === 'model').map((note) => note.text),
  };
}

export function isEmptyAppRevision(revision: AppRevision): boolean {
  return revision.add.length === 0 && revision.remove.length === 0 && revision.title === null;
}

function viewerOf(data: WebAppData): ViewerData | undefined {
  return data.config?.template === 'viewer' ? (data.config.viewer as ViewerData) : undefined;
}

function customOf(data: WebAppData): CustomAppData | undefined {
  return data.config?.template === 'custom' ? (data.config.custom as CustomAppData) : undefined;
}

/** Every widget list nested in a widget: container children and tab contents. */
function childLists(widget: CustomWidget): CustomWidget[][] {
  const config = widget.config as unknown as {
    widgets?: CustomWidget[];
    tabs?: Array<{ widgets?: CustomWidget[] }>;
  };
  const out: CustomWidget[][] = [];
  if (Array.isArray(config.widgets)) out.push(config.widgets);
  for (const tab of Array.isArray(config.tabs) ? config.tabs : []) {
    if (Array.isArray(tab.widgets)) out.push(tab.widgets);
  }
  return out;
}

/** Visit every widget in a list, including those nested in containers and tabs. */
function walk(widgets: CustomWidget[], visit: (widget: CustomWidget) => void): void {
  for (const widget of widgets) {
    visit(widget);
    for (const list of childLists(widget)) walk(list, visit);
  }
}

/** Take every widget of a kind out of a list and its nested lists; the count taken. */
function removeKind(widgets: CustomWidget[], kind: string): number {
  let removed = 0;
  for (let index = widgets.length - 1; index >= 0; index -= 1) {
    const widget = widgets[index]!;
    if (widget.kind === kind) {
      widgets.splice(index, 1);
      removed += 1;
    } else {
      for (const list of childLists(widget)) removed += removeKind(list, kind);
    }
  }
  return removed;
}

/** The fixed-list widgets an app holds now, whichever template it is. */
export function widgetKindsOf(data: WebAppData): AppWidget[] {
  const out: AppWidget[] = [];
  const viewer = viewerOf(data);
  const custom = customOf(data);
  if (viewer) {
    const tools = (viewer.tools ?? []) as ViewerTool[];
    for (const kind of APP_WIDGETS) {
      const tool = viewerToolFor(kind);
      if (tool && tools.includes(tool)) out.push(kind);
    }
  } else if (custom) {
    // The first page only, which is the page a revision changes, so what the
    // model is told and what the preview compares match what is written.
    walk(custom.pages?.[0]?.widgets ?? [], (widget) => {
      if (WIDGET_SET.has(widget.kind) && !out.includes(widget.kind as AppWidget)) {
        out.push(widget.kind as AppWidget);
      }
    });
  }
  return out;
}

/** Both of the templates a revision can change, or null for any other. */
export function isRevisableApp(data: unknown): data is WebAppData {
  const template = (data as { template?: unknown } | null)?.template;
  return template === 'viewer' || template === 'custom';
}

/**
 * The app as it would be after the revision, on a copy. A viewer gets
 * tools added or taken off; a custom app gets widgets taken off the
 * page, and new ones placed in a free row under what is there, so
 * nothing the person arranged moves.
 */
export function applyAppRevision(
  data: WebAppData,
  revision: AppRevision,
  notes: PlanNote[],
): WebAppData {
  const next = structuredClone(data);
  const viewer = viewerOf(next);
  if (viewer) {
    let tools = [...(viewer.tools ?? [])] as ViewerTool[];
    for (const kind of revision.remove) {
      const tool = viewerToolFor(kind);
      if (tool) tools = tools.filter((entry) => entry !== tool);
      else notes.push({ source: 'server', text: `This app does not have "${kind}", so there was nothing to remove.` });
    }
    for (const kind of revision.add) {
      const tool = viewerToolFor(kind);
      if (!tool) {
        notes.push({
          source: 'server',
          text: `"${kind}" is only in a custom app. This app is the plain viewer, so it was not added.`,
        });
      } else if (!tools.includes(tool)) tools.push(tool);
    }
    viewer.tools = tools;
    return next;
  }
  const stored = customOf(next);
  if (stored) {
    // An app saved before the last grid change is still in the old grid. The
    // designer migrates it on load, so do the same first: new widgets are made in
    // the current grid and would otherwise be scaled a second time on load.
    const custom = migrateCustomAppData(stored);
    (next.config as { custom: CustomAppData }).custom = custom;
    const page = custom.pages[0];
    if (!page) return next;
    for (const kind of revision.remove) {
      if (removeKind(page.widgets, kind) === 0) {
        notes.push({ source: 'server', text: `This app does not have "${kind}" on its first page, so there was nothing to remove.` });
      }
    }
    const map = page.widgets.find((widget) => widget.kind === 'map');
    const wanted = revision.add.filter((kind) => {
      if (!CUSTOM_ADDABLE.has(kind)) {
        notes.push({ source: 'server', text: `"${kind}" cannot be added to a custom app from here. Add it in the app builder.` });
        return false;
      }
      let present = false;
      walk(page.widgets, (widget) => {
        if (widget.kind === kind) present = true;
      });
      return !present;
    });
    if (wanted.length > 0 && !map) {
      notes.push({ source: 'server', text: 'This app has no map widget on its first page, so nothing was added.' });
      return next;
    }
    if (wanted.length > 0 && map) {
      // Free row under everything on the page, in the app's own grid.
      const row = page.widgets.reduce((low, widget) => Math.max(low, widget.layout.row + widget.layout.rowSpan), 1);
      let col = 1;
      for (const widget of customWidgetsFor(wanted, custom.mapId ?? '')) {
        const config = { ...(widget.config as unknown as Record<string, unknown>) };
        if ('mapWidgetId' in config) config.mapWidgetId = map.id;
        const placed: CustomWidget = {
          ...widget,
          id: uniqueId(page.widgets, widget.id),
          layout: { ...widget.layout, col, row },
          config: config as unknown as CustomWidget['config'],
        };
        col += widget.layout.colSpan;
        page.widgets.push(placed);
      }
    }
  }
  return next;
}

function uniqueId(widgets: CustomWidget[], wanted: string): string {
  const taken = new Set<string>();
  walk(widgets, (widget) => taken.add(widget.id));
  let id = wanted;
  for (let n = 2; taken.has(id); n += 1) id = `${wanted}_${n}`;
  return id;
}

/** Added and removed widgets between two states of the same app, plus a new title. */
export function describeAppChanges(
  before: WebAppData,
  after: WebAppData,
  titleBefore: string,
  titleAfter: string | null,
): RevisionChange[] {
  const out: RevisionChange[] = [];
  if (titleAfter && titleAfter !== titleBefore) {
    out.push({ scope: 'item', what: 'title', before: titleBefore, after: titleAfter });
  }
  const was = widgetKindsOf(before);
  const now = widgetKindsOf(after);
  for (const kind of now) if (!was.includes(kind)) out.push({ scope: 'app', what: 'widget-added', widget: kind });
  for (const kind of was) if (!now.includes(kind)) out.push({ scope: 'app', what: 'widget-removed', widget: kind });
  return out;
}

export { VIEWER_KINDS };
