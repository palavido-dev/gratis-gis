// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The sentences the ArcGIS export writes on the server (#958).
 *
 * The planner and the runner used to store finished English sentences in a
 * job's report, so a German, Spanish, French or Portuguese page showed the
 * most important text (what will not be sent, why a run failed) in English.
 * Now each message is stored as a code, its values, and the English sentence
 * as a fallback. The page translates the code with its own catalogs and falls
 * back to the stored sentence for a job saved before this change, or for a
 * code a page does not know.
 *
 * `{name}` marks a value. The same table is the English catalog on the page,
 * so the server's fallback sentence and the English page cannot drift apart.
 */
export const EXPORT_AGO_MESSAGES = {
  // Layers and files, in the dry run
  layerNoDefinition: 'This layer has no stored layer definition, so there is nothing to send.',
  attachmentsTooBig: '{count} attachment(s) are larger than {mb} MB and will not be sent.',
  changedLeftAlone: 'Sent before and changed since. It is left as it is in ArcGIS; choose "replace" to send the changes.',
  resumeRebuilt: 'An earlier run stopped partway. The copy in ArcGIS is rebuilt from scratch.',
  unsafeMarkup:
    'ArcGIS removes unsafe markup (such as script tags) from text values when they are added. Values that contain it will arrive changed.',
  fileNotFound: 'The stored file could not be found for this item.',
  fileNoItemType: 'ArcGIS has no matching item type for this kind of file.',
  fileTooBig: 'Larger than {mb} MB, which this version does not upload. Send it from ArcGIS Pro or the web page by hand.',
  fileSkippedNotOurs: 'Skipped a file of "{title}" that is not stored where files are kept.',

  // Items this version does not send
  notSentMaps: 'Maps were not selected to be sent.',
  notSentNoEquivalent: 'ArcGIS has no equivalent that takes the stored file as is.',
  notSentGeneric: 'Not sent by this version.',
  notSentGroups: 'Groups were not selected to be sent.',
  notSentPeople: 'People are not sent; items go to the signed-in ArcGIS user.',

  // Web maps, groups and sharing, in the dry run
  webMapNoLayers: 'None of its layers could be sent, so the web map would be empty and is not made.',
  webMapStyling:
    'A web map is built from what is stored here. ArcGIS draws it with its own styling engine, so colours and sizes can look a little different.',
  groupPublicMadeOrg: 'Public here, made an organization group in ArcGIS. Nothing is made public.',
  groupsOnlyYou: 'Groups are created with only you as a member. People are not sent, so nobody else is added.',
  sharingPublicHere: '{count} item(s) are public here. They are shared with your ArcGIS organization, not with everyone.',
  sharingOrgNamed: '"The organization" means everyone in "{org}", which can be a larger group than this one.',
  sharingOrgUnnamed: '"The organization" means everyone in your ArcGIS organization, which can be a larger group than this one.',
  sharingWider:
    '{count} item(s) are shared in ArcGIS more widely than they are here. Groups are removed on the run. Sharing with the organization cannot be removed through the ArcGIS API as far as we know, so those items are listed in the result and need making private in ArcGIS by hand.',
  sharingGroupsNotSent: 'Groups are not part of this send, so sharing with groups only reaches groups sent earlier.',
  sharingNeverPublic:
    'Sharing never makes anything public in ArcGIS. People who can see an item there are members of your ArcGIS organization or of the groups you chose.',

  // The check against the signed-in ArcGIS user
  privilegeMissing:
    'The ArcGIS user "{user}" lacks the privilege {privilege}, which sending {what} needs. Ask an ArcGIS administrator for a role that has it.',
  privilegesUnlisted:
    "ArcGIS did not list this user's privileges, so they were not checked. A run may stop at the first thing the user may not do.",
  serversUnlisted:
    'ArcGIS did not list the servers it uses, so a run may refuse a service it creates on another server. This is usual on Enterprise portals set up with a separate hosting server; the run reports it if it happens.',
  throttled: 'ArcGIS asked us to slow down during the check.',

  // The run
  addedAfterDryRun: '"{title}" was added after the dry run and was not sent. Run the dry run again to include it.',
  stoppedCancelled: 'Stopped because it was cancelled.',
  skipNoDefinition: 'No stored layer definition.',
  skipUnchanged: 'Already sent and unchanged.',
  skipChangedLeft: 'Already sent and changed since; left as it is.',
  skipFieldsChanged: 'The fields changed since it was sent. Delete the copy in ArcGIS and run again to send the new fields.',
  skipNoStoredFile: 'No stored file, or no matching ArcGIS item type.',
  skipTooLarge: 'Too large for this version.',
  skipWebMapEmpty: 'None of its layers were sent, so there is nothing to show.',
  attachmentTooBig: 'Attachment "{file}" is larger than {mb} MB and was not sent.',
  attachmentFailed: 'Attachment "{file}" was not sent: {reason}',
  groupsCreatedOnlyYou: 'Groups were created with only you as a member. People are not sent.',
  groupNotShared: 'ArcGIS did not share it with {count} group(s).',
  stillSharedWider:
    'Still shared with your ArcGIS organization, though not any more here (make them private in ArcGIS): {names}.',
  stillSharedWiderMore:
    'Still shared with your ArcGIS organization, though not any more here (make them private in ArcGIS): {names}, and {more} more.',
  sharedCount: 'Shared {count} item(s) in ArcGIS.',

  // Why a job ended
  jobCouldNotRun: 'The export could not run.',
  jobStale:
    'The export stopped before it finished (the server was interrupted). Sign in again and run it again: what was already sent is remembered.',
  jobCancelled: 'Cancelled.',
  jobSignInExpiredPartway:
    'The ArcGIS sign-in expired part way. Sign in again and run it again: what was already sent is remembered and not sent twice.',
  jobSignInExpired: 'The ArcGIS sign-in has expired. Sign in again.',
  jobDryRunFailed: 'The dry run failed.',
  jobFailed: 'The export failed.',

  // What changed when a layer's fields were converted
  fieldRenamed: 'Field "{field}" is named "{target}" there (names are letters, digits and underscore).',
  fieldMultiText: 'Field "{field}" holds several choices; they are sent as one comma separated text.',
  pickListMultiNotSent:
    'The pick list of "{field}" was not sent: the field holds several choices as one text. Its choices are listed in the field description.',
  pickListCodesNotNumbers: 'The pick list of "{field}" has codes that are not numbers, so it was not sent.',
  pickListCodesNotWhole:
    'The pick list of "{field}" has codes that are not whole numbers, and the field holds whole numbers, so it was not sent.',
  pickListLong: 'The pick list of "{field}" has {count} entries. ArcGIS may refuse or slow down with a list that long.',
  pickListShared: 'The pick list of "{field}" is a shared list item; it was not sent as a domain.',
  rangeNotSent: 'The range of "{field}" was not sent (not a number column).',
  valuesCut: '{count} value(s) of "{field}" were longer than the field width and were cut.',
  valuesOutOfRange: '{count} value(s) of "{field}" are not whole numbers in range and were left empty.',
  valuesNotInList:
    '{count} value(s) of "{field}" are not in its pick list. They are sent as they are, and ArcGIS may show them as invalid.',
  featuresNoLocation: '{count} feature(s) have no usable location and were sent without one.',
  geometryPoint: 'A point layer feature that is not a single point was left without a location.',
  geometryLine: 'A line layer feature that is not a line was left without a location.',
  geometryPolygon: 'A polygon layer feature that is not a polygon was left without a location.',

  // What changed when a map became a web map
  filterFieldNotSent:
    'The filter uses "{field}", which was not sent, so the layer has no filter in ArcGIS and shows more than it does here.',
  filterNumberVsText:
    'A filter compares the number field "{field}" with "{value}", which is not a number, so the layer has no filter in ArcGIS and shows more than it does here.',
  filterTextAsNumber:
    'A filter compares the text field "{field}" as a number, so the layer has no filter in ArcGIS and shows more than it does here.',
  filterValueNotNumber:
    'A filter compares with "{value}", which is not a number, so the layer has no filter in ArcGIS and shows more than it does here.',
  filterOperator:
    'The filter operator "{op}" has no ArcGIS form, so the layer has no filter in ArcGIS and shows more than it does here.',
  colourFieldNotSent: 'The colours depend on "{field}", which was not sent, so one colour is used.',
  colourClassesNumbers: 'The colour classes are not usable (the break values and colours do not match), so one colour is used.',
  colourClassesNotNumber: 'The colour classes are not usable (the field is not a number), so one colour is used.',
  colourDateRanges: 'Colours by date ranges have no ArcGIS form here, so one colour is used.',
  popupCustom: 'The popup is a custom template, which is not carried over; ArcGIS shows all fields instead.',
  layerDataNotSent: 'Its data layer "{name}" was not sent, so this layer is left out of the web map.',
  layerSentBeforeFields:
    'This layer was sent before its field names were kept. Send it again with "replace" to carry its filter, colours and popup fields.',
  layerUrlCredential: "A credential was taken out of the layer's web address. Add it in ArcGIS if the service needs one.",
  layerKindUnsupported: 'A {kind} layer has no ArcGIS equivalent here and is left out.',
  notCarriedLabels: 'Labels are not carried over.',
  notCarriedExpressions: 'Expression fields are not carried over.',
  notCarriedTimeFilter: 'The time filter is not carried over.',
  notCarriedBoundaryFilter: 'The boundary filter is not carried over.',
  notCarriedScaledSymbols: 'Symbols that change with zoom are not carried over.',
  notCarriedAccessRules: 'Its own access rules are not carried over.',
  notCarriedIcon: 'The icon is not carried over (it is drawn as a circle).',
  mapTerrain: 'The 3D terrain is not carried over.',
  mapDrawings: 'Drawings on the map are not carried over.',
  mapViewScope: 'The default view scope is not carried over.',
  basemapFallback: 'The map\'s own basemap is not one of this organization\'s basemaps, so "{title}" is used instead.',
  basemapKey: 'The basemap "{title}" uses this install\'s own key, which is never sent. Pick a basemap in ArcGIS.',
  basemapCredential: "A credential was taken out of the basemap's web address. The basemap may need one in ArcGIS.",
  basemapNone: "The web map has no basemap of its own; ArcGIS's Topographic basemap is used.",
} as const;

export type ExportAgoMessageCode = keyof typeof EXPORT_AGO_MESSAGES;
export type ExportAgoMessageParams = Record<string, string | number>;

/**
 * One stored message. `text` is the English sentence, kept for a page that
 * cannot translate it. `scope` names what it is about (a layer, a web map)
 * and is shown before the sentence, as in "Roads: ...".
 */
export interface ExportAgoMessage {
  code: ExportAgoMessageCode | 'raw';
  params?: ExportAgoMessageParams;
  text: string;
  scope?: string;
}

/** Fill the `{name}` values of an English template. */
export function fillExportAgoTemplate(template: string, params?: ExportAgoMessageParams): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (params && name in params ? String(params[name]) : whole));
}

/** A message by code, with its English sentence filled in. */
export function exportAgoMessage(code: ExportAgoMessageCode, params?: ExportAgoMessageParams): ExportAgoMessage {
  const text = fillExportAgoTemplate(EXPORT_AGO_MESSAGES[code], params);
  return params ? { code, params, text } : { code, text };
}

/** Text with no code, such as the reason ArcGIS gave. It is shown as written. */
export function rawExportAgoMessage(text: string): ExportAgoMessage {
  return { code: 'raw', text };
}

/** The same message, about a named layer, web map or file. */
export function scopedExportAgoMessage(message: ExportAgoMessage, scope: string): ExportAgoMessage {
  return { ...message, scope, text: `${scope}: ${message.text}` };
}

/** What a stored report holds in a message place: new objects, or old plain sentences. */
export type StoredExportAgoMessage = ExportAgoMessage | string;

/** The English sentence of a stored message, new or old. */
export function exportAgoMessageText(message: StoredExportAgoMessage): string {
  return typeof message === 'string' ? message : message.text;
}

/** The code behind an old stored sentence that a job-ending message always used, if it matches. */
export function exportAgoCodeForSentence(sentence: string): ExportAgoMessageCode | null {
  for (const code of JOB_CODES) if (EXPORT_AGO_MESSAGES[code] === sentence) return code;
  return null;
}

const JOB_CODES: ExportAgoMessageCode[] = [
  'jobCouldNotRun',
  'jobStale',
  'jobCancelled',
  'jobSignInExpiredPartway',
  'jobSignInExpired',
  'jobDryRunFailed',
  'jobFailed',
];
