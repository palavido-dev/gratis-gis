// SPDX-License-Identifier: AGPL-3.0-or-later

/** The one raw statement the restamp pass runs, in its own file so the Postgres spec runs the very same text. */
export interface RawExec {
  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

/**
 * Sets only the `requiredEngineVersion` key of a form, and only while the form still holds exactly the data that was read.
 * Raw SQL on purpose: an ORM update would rewrite the whole document (losing an author's save in between) and set the
 * form's edit time. Returns the rows changed (0 when the form was saved in the meantime).
 */
export function setFormStampSql(db: RawExec, id: string, stamp: number, expected: unknown): Promise<number> {
  return db.$executeRaw`
    UPDATE item
       SET data_json = jsonb_set(data_json, '{requiredEngineVersion}', to_jsonb(${stamp}::int))
     WHERE id = ${id}::uuid AND type = 'form' AND data_json = ${JSON.stringify(expected)}::jsonb`;
}
