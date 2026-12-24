// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Keeping a source file's own ids as the portal's feature ids.
 *
 * A geodatabase GlobalID reaches the importer as a text value in braces and capitals, such as
 * {6F9619FF-8B86-D011-B42D-00C04FC964FF}. The portal's feature id is the same 128 bit value in its
 * usual lower case form without braces. Other layers, related records, attachments and outside
 * systems hold these ids, so an import that is asked to keep them must turn each one into exactly
 * that form, and refuse anything that is not an id rather than make a new one without saying so.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The portal form of an id value, or null when the value is not an id. */
export function globalIdFromValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (text.startsWith('{') && text.endsWith('}')) text = text.slice(1, -1);
  text = text.toLowerCase();
  return UUID.test(text) ? text : null;
}

/** An import that was asked to keep ids and cannot. The message is shown to the person as it stands. */
export class ImportIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportIdError';
  }
}

/** A replace that was asked to keep edits and found some. The message is shown to the person as it stands. */
export class ImportGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportGuardError';
  }
}

/**
 * The key of `column` in a feature's properties. A file geodatabase keeps the case the author gave a
 * field, and the person naming the column may not have copied it exactly, so the exact name wins and
 * a case-insensitive match is the fallback. Undefined when the column is not there.
 */
export function idColumnKey(properties: Record<string, unknown>, column: string): string | undefined {
  if (column in properties) return column;
  const wanted = column.toLowerCase();
  return Object.keys(properties).find((k) => k.toLowerCase() === wanted);
}

/** What the person is told about the first row that has no usable id. */
export function badIdMessage(column: string, rowNumber: number, value: unknown): string {
  const shown =
    value === undefined || value === null || value === ''
      ? 'is empty'
      : `holds "${String(value).slice(0, 60)}", which is not an id`;
  return (
    `Row ${rowNumber}: the "${column}" column ${shown}. ` +
    'Every row must have an id in the form {XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX} when ids are kept. Nothing was imported.'
  );
}

/** What the person is told when the file has no column of the name that was asked for. */
export function missingColumnMessage(column: string, columns: readonly string[]): string {
  const shown = columns.slice(0, 40);
  const list = shown.length === 0 ? 'none' : shown.join(', ') + (columns.length > shown.length ? ' and others' : '');
  return `The file has no column named "${column}". Its columns are: ${list}. Nothing was imported.`;
}

/** What the person is told when a replace was asked to keep edits and the layer has been edited. */
export function editedSinceCopyMessage(
  edits: number,
  people: readonly string[],
  first: Date | null,
  last: Date | null,
): string {
  const who = people.length === 0 ? 'someone' : people.slice(0, 5).join(', ') + (people.length > 5 ? ' and others' : '');
  const when = first && last ? ` between ${first.toISOString()} and ${last.toISOString()}` : '';
  return (
    `The portal copy of this layer has been edited since it was last copied: ${edits} change${edits === 1 ? '' : 's'} by ${who}${when}. ` +
    'A replace would delete those edits and the layer\'s history, so nothing was replaced. Look at the edits first, or replace without the guard to discard them.'
  );
}

/** The layer's attachments are not what the last copy left. Adding or removing one leaves no feature edit behind. */
export function attachmentsChangedMessage(changes: number): string {
  return (
    `Attachments were added or removed ${changes === 1 ? 'once' : `${changes} times`} on the portal copy of this layer since it was last copied. ` +
    'A replace would not keep the changes, so nothing was replaced. Look at the attachments first, or replace without the guard to discard them.'
  );
}

/** A layer copied before attachment changes were counted, which holds files. */
export function attachmentsCannotTellMessage(files: number): string {
  return (
    `This layer was copied before the portal counted attachment changes, and it holds ${files} attachment${files === 1 ? '' : 's'}, ` +
    'so a change to them cannot be seen. Nothing was replaced. Look at the attachments, or replace without the guard.'
  );
}

/**
 * A layer imported before the portal recorded where a copy left it. It holds features, so a replace could
 * destroy edits, but there is no way to know. The person decides, knowing that.
 */
export function cannotTellMessage(features: number): string {
  return (
    `This layer holds ${features} feature${features === 1 ? '' : 's'} and was copied before the portal began recording whether anyone edits a copy, so the portal cannot tell whether anyone has edited it since. ` +
    'Nothing was replaced. Check the layer yourself, then replace without the guard if you are sure it is untouched.'
  );
}

/** A replace that must keep edits found the layer holding features that no copy made. */
export function notACopyMessage(features: number): string {
  return (
    `This layer already holds ${features} feature${features === 1 ? '' : 's'} and was not made by an earlier copy, so a replace would delete work the portal does not know about. ` +
    'Nothing was replaced.'
  );
}

/** What the person is told when the same id appears on more than one row of the file. */
export function repeatedIdMessage(column: string, ids: readonly string[], more: boolean): string {
  const list = ids.map((id) => `{${id.toUpperCase()}}`).join(', ');
  return (
    `The "${column}" column holds the same id on more than one row: ${list}${more ? ' and others' : ''}. ` +
    'An id must belong to one feature only, so nothing was imported.'
  );
}
