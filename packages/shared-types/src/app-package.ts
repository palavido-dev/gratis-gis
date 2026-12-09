// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The file an app is exported to and imported from (#856).
 *
 * One JSON file holds a custom app (or an app template), the custom
 * theme it uses, the uploaded images it shows, and a list of what it
 * depends on by name and type. It never holds feature data, tokens,
 * or anything about the people on the install it came from.
 *
 * `formatVersion` is the version of THIS file layout. The app inside
 * keeps its own `version` (the canvas grid), which an import migrates
 * the same way opening the app does, so an export made before the app
 * schema changed still imports.
 */
import type { CustomAppData } from './custom-app';

export const APP_PACKAGE_FORMAT = 'gratisgis-app';
/** Newest layout this build writes and reads. */
export const APP_PACKAGE_VERSION = 1;

/** Largest single image carried in a package, in bytes before encoding. */
export const APP_PACKAGE_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** Largest total of images in a package, in bytes before encoding. */
export const APP_PACKAGE_MAX_IMAGE_TOTAL_BYTES = 6 * 1024 * 1024;
/** Most dependencies and images one package may list. */
export const APP_PACKAGE_MAX_DEPENDENCIES = 500;
export const APP_PACKAGE_MAX_IMAGES = 50;

export type AppPackageKind = 'app' | 'template';

export interface AppPackageField {
  name: string;
  type: string;
}

export interface AppPackageLayer {
  /** The layer's id inside its item (the `layerKey` an app target holds). */
  key: string;
  label: string;
  fields: AppPackageField[];
}

export interface AppPackageDependency {
  /** Id of the item on the install this was exported from. Keys every choice. */
  id: string;
  /** Item type, such as `map`, `data_layer`, `theme` or `file`. */
  type: string;
  /** Title on the source install, to help pick the match. */
  title: string;
  /** Layers with field names and types, for a data layer. */
  layers?: AppPackageLayer[];
  /** The fields the app reads, by layer key. Best effort: see app-package-fields. */
  fieldsUsed?: Array<{ layerKey: string; fields: string[] }>;
  /** True when the exporter could not read the item, so only its id is known. */
  unavailable?: boolean;
  /** True when the package carries this item (a theme or an image). */
  included?: boolean;
}

export interface AppPackageImage {
  /** Id of the file item on the source install. */
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /** The bytes, base64. */
  data: string;
}

export interface AppPackageTheme {
  /** Id of the theme item on the source install. */
  id: string;
  title: string;
  description?: string;
  data: unknown;
}

export interface AppPackage {
  format: typeof APP_PACKAGE_FORMAT;
  formatVersion: number;
  exportedAt: string;
  kind: AppPackageKind;
  title: string;
  description?: string;
  tags?: string[];
  /** The app as saved. Migrated to the current schema on import. */
  app: CustomAppData;
  dependencies: AppPackageDependency[];
  theme?: AppPackageTheme;
  images?: AppPackageImage[];
  /** Plain-words notes from the export, such as credentials taken out of a URL. */
  notes?: string[];
}

/** What an import does with one dependency. */
export type AppPackageChoice =
  | { action: 'use'; itemId: string; layerKeys?: Record<string, string> }
  /** A theme or image the package carries: create it here. */
  | { action: 'create' }
  | { action: 'skip' };

/** One import candidate with the field check against the dependency's needs. */
export interface AppPackageCandidate {
  id: string;
  title: string;
  check?: AppPackageLayerCheck[];
}

export interface AppPackageLayerCheck {
  /** Layer key on the source install. */
  layerKey: string;
  /** Layer key chosen here, or null when the item has no matching layer. */
  matchedLayerKey: string | null;
  matchedLayerLabel: string | null;
  missingFields: string[];
}

export interface AppPackagePreviewDependency extends AppPackageDependency {
  /** What the import does unless told otherwise. */
  defaultChoice: AppPackageChoice;
  candidates: AppPackageCandidate[];
}

export interface AppPackagePreview {
  kind: AppPackageKind;
  title: string;
  formatVersion: number;
  dependencies: AppPackagePreviewDependency[];
  notes: string[];
}

export interface AppPackageImportResult {
  id: string;
  kind: AppPackageKind;
  /** Items this import created besides the app (a theme, images). */
  createdItemIds: string[];
  /** Widgets that now show "needs a source", and why. */
  warnings: string[];
}
