// SPDX-License-Identifier: AGPL-3.0-or-later
import { OgcServiceError } from '../ogc-exception.js';
import { escapeXml, textOf, type OgcXmlNode } from '../ogc-xml.js';
import { DEFAULT_SRS, readGml, type ParsedGml } from './gml.js';
import { oidOfResourceId } from './wfs-filter.js';

/**
 * WFS-T requests and the response. Pure: no database, no HTTP.
 *
 * WFS 2.0 is the service's own dialect. A WFS 1.1.0 or 1.0.0 Transaction is
 * read too, because QGIS sends its edits that way even on a 2.0.0 connection
 * (3.44 as 1.0.0 with `gml:coordinates`, 4.0 as 1.1.0): the 1.x namespace, `Property/Name`, `ogc:FeatureId fid` filters and GML 3.1.1
 * geometry. It is answered in the shape of the version it was sent in, which is what QGIS reads.
 *
 * Insert, Update and Delete are read; Replace and Native are refused. An
 * Update or Delete names features by ResourceId only (what QGIS sends), so
 * a filter can never become a bulk edit. Values stay text here: the layer's
 * own field rules turn them into numbers, dates and the rest when the
 * edit is applied.
 */

const fail = (code: ConstructorParameters<typeof OgcServiceError>[0], msg: string, loc?: string) => new OgcServiceError(code, msg, loc);

/** One property of an inserted or updated feature. */
export interface TxValue {
  name: string;
  /** Text, or null for an element marked nil or left without a value. */
  value: string | null;
  /** Set when the value is a GML geometry. */
  geometry: ParsedGml | null;
}

export type TxOp =
  | { kind: 'insert'; handle: string | null; typeName: string; props: TxValue[] }
  | { kind: 'update'; handle: string | null; typeName: string; props: TxValue[]; oids: number[] }
  | { kind: 'delete'; handle: string | null; typeName: string; oids: number[] };

export type TxVersion = '1.0.0' | '1.1.0' | '2.0.0';

export interface TransactionRequest {
  op: 'Transaction';
  /** The dialect the request was written in, and the one the answer uses. */
  version: TxVersion;
  ops: TxOp[];
}

const WFS_11_NS = 'http://www.opengis.net/wfs';

/** The local part of a type name, `gg:L<id>` to `L<id>`. */
function bare(typeName: string): string {
  const i = typeName.indexOf(':');
  return (i >= 0 ? typeName.slice(i + 1) : typeName).trim();
}

/** A property reference such as `gg:name` or `/gg:name`, reduced to the property's own name. */
function propertyName(ref: string): string {
  const t = ref.trim();
  const slash = t.lastIndexOf('/');
  const last = slash >= 0 ? t.slice(slash + 1) : t;
  const colon = last.indexOf(':');
  return colon >= 0 ? last.slice(colon + 1) : last;
}

function checkInputFormat(node: OgcXmlNode): void {
  const f = node.attrs['inputFormat'];
  if (f !== undefined && f.trim() !== '' && !/gml/i.test(f)) {
    throw fail('InvalidParameterValue', `Input format ${f} is not supported. Send GML 3.2`, 'inputFormat');
  }
}

/** The value of one property element: a GML geometry, nil, or text. */
function readValue(name: string, node: OgcXmlNode, counter: { n: number }): TxValue {
  if (node.attrs['nil'] === 'true' || node.attrs['nil'] === '1') return { name, value: null, geometry: null };
  if (node.children.length > 0) {
    const gml = node.children.length === 1 ? node.children[0]! : null;
    if (!gml || gml.ns === null || !gml.ns.startsWith('http://www.opengis.net/gml')) throw fail('InvalidParameterValue', `${name} holds elements that are not one GML geometry`, name);
    return { name, value: null, geometry: readGml(gml, DEFAULT_SRS, counter) };
  }
  return { name, value: textOf(node), geometry: null };
}

/** A Filter made only of ResourceId elements, as ObjectIDs of the type. */
function readResourceIds(filter: OgcXmlNode | undefined, typeName: string, op: string): number[] {
  if (!filter) throw fail('MissingParameterValue', `${op} needs a Filter with ResourceId or FeatureId elements`, 'Filter');
  const kids = filter.children;
  // ResourceId is the 2.0 form, FeatureId (with fid) the 1.1.0 form QGIS sends.
  if (kids.length === 0 || !kids.every((k) => k.local === 'ResourceId' || k.local === 'FeatureId')) {
    throw fail('OptionNotSupported', `${op} accepts feature id filters only`, 'Filter');
  }
  const local = bare(typeName);
  return kids.map((k) => {
    const rid = (k.local === 'FeatureId' ? k.attrs['fid'] : k.attrs['rid']) ?? '';
    const oid = oidOfResourceId(rid, local);
    if (oid === null) throw fail('InvalidParameterValue', `The ResourceId "${rid}" does not name a feature of ${typeName}`, 'ResourceId');
    return oid;
  });
}

function typeNameOf(node: OgcXmlNode): string {
  const t = node.attrs['typeName'];
  if (t === undefined || t.trim() === '') throw fail('MissingParameterValue', `${node.local} needs a typeName`, 'typeName');
  return t.trim();
}

/** Read a wfs:Transaction element. */
export function parseTransaction(root: OgcXmlNode): TransactionRequest {
  const old = root.ns === WFS_11_NS;
  const v = root.attrs['version'];
  const known = old ? v === '1.0.0' || v === '1.1.0' : v === '2.0.0' || v === '2.0';
  if (v !== undefined && v !== '' && !known) {
    throw fail('VersionNegotiationFailed', old ? 'A WFS 1.x transaction must say version 1.0.0 or 1.1.0' : 'Only WFS version 2.0.0, or a 1.0.0 or 1.1.0 transaction, is supported', 'version');
  }
  if (root.attrs['lockId'] !== undefined && root.attrs['lockId'].trim() !== '') {
    throw fail('OptionNotSupported', 'Locks are not supported', 'lockId');
  }
  const counter = { n: 0 };
  const ops: TxOp[] = [];
  for (const node of root.children) {
    const handle = node.attrs['handle'] !== undefined && node.attrs['handle'] !== '' ? node.attrs['handle'] : null;
    switch (node.local) {
      case 'Insert': {
        checkInputFormat(node);
        if (node.children.length === 0) throw fail('InvalidParameterValue', 'Insert holds no feature', 'Insert');
        for (const feature of node.children) {
          const props: TxValue[] = [];
          const seen = new Set<string>();
          for (const p of feature.children) {
            if (seen.has(p.local)) throw fail('InvalidParameterValue', `The property ${p.local} appears twice`, p.local);
            seen.add(p.local);
            props.push(readValue(p.local, p, counter));
          }
          ops.push({ kind: 'insert', handle, typeName: feature.local, props });
        }
        break;
      }
      case 'Update': {
        checkInputFormat(node);
        const typeName = typeNameOf(node);
        const props: TxValue[] = [];
        const seen = new Set<string>();
        for (const p of node.children.filter((c) => c.local === 'Property')) {
          const ref = p.children.find((c) => c.local === 'ValueReference' || c.local === 'Name');
          if (!ref || textOf(ref).trim() === '') throw fail('MissingParameterValue', 'A Property needs a ValueReference', 'ValueReference');
          if (ref.attrs['action'] !== undefined && ref.attrs['action'] !== 'replace') {
            throw fail('OptionNotSupported', 'Only the replace action is supported on a property', 'action');
          }
          const name = propertyName(textOf(ref));
          if (seen.has(name)) throw fail('InvalidParameterValue', `The property ${name} appears twice`, name);
          seen.add(name);
          const value = p.children.find((c) => c.local === 'Value');
          props.push(value ? readValue(name, value, counter) : { name, value: null, geometry: null });
        }
        if (props.length === 0) throw fail('MissingParameterValue', 'Update names no property to change', 'Property');
        const oids = readResourceIds(node.children.find((c) => c.local === 'Filter'), typeName, 'Update');
        ops.push({ kind: 'update', handle, typeName, props, oids });
        break;
      }
      case 'Delete': {
        const typeName = typeNameOf(node);
        const oids = readResourceIds(node.children.find((c) => c.local === 'Filter'), typeName, 'Delete');
        ops.push({ kind: 'delete', handle, typeName, oids });
        break;
      }
      case 'Replace':
        throw fail('OptionNotSupported', 'Replace is not supported. Use Update', 'Replace');
      case 'Native':
        throw fail('OptionNotSupported', 'Native is not supported', 'Native');
      default:
        throw fail('OperationParsingFailed', `${node.local} is not a transaction action`, node.local);
    }
  }
  if (ops.length === 0) throw fail('MissingParameterValue', 'The transaction holds no action', 'Transaction');
  return { op: 'Transaction', version: old ? (v === '1.0.0' ? '1.0.0' : '1.1.0') : '2.0.0', ops };
}

export interface TransactionSummary {
  inserted: Array<{ handle: string | null; rid: string }>;
  updated: number;
  deleted: number;
}

/** The TransactionResponse for a transaction that was applied, in the dialect it was sent in. */
export function buildTransactionResponse(s: TransactionSummary, version: TxVersion = '2.0.0'): string {
  if (version === '1.1.0') return buildResponse11(s);
  if (version === '1.0.0') return buildResponse10(s);
  const results =
    s.inserted.length === 0
      ? ''
      : `<wfs:InsertResults>${s.inserted
          .map((i) => `<wfs:Feature${i.handle !== null ? ` handle="${escapeXml(i.handle)}"` : ''}><fes:ResourceId rid="${escapeXml(i.rid)}"/></wfs:Feature>`)
          .join('')}</wfs:InsertResults>`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<wfs:TransactionResponse version="2.0.0" xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:fes="http://www.opengis.net/fes/2.0">` +
    `<wfs:TransactionSummary><wfs:totalInserted>${s.inserted.length}</wfs:totalInserted><wfs:totalUpdated>${s.updated}</wfs:totalUpdated>` +
    `<wfs:totalReplaced>0</wfs:totalReplaced><wfs:totalDeleted>${s.deleted}</wfs:totalDeleted></wfs:TransactionSummary>` +
    results +
    `</wfs:TransactionResponse>\n`
  );
}

function buildResponse11(s: TransactionSummary): string {
  const results =
    s.inserted.length === 0
      ? ''
      : `<wfs:InsertResults>${s.inserted
          .map((i) => `<wfs:Feature${i.handle !== null ? ` handle="${escapeXml(i.handle)}"` : ''}><ogc:FeatureId fid="${escapeXml(i.rid)}"/></wfs:Feature>`)
          .join('')}</wfs:InsertResults>`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<wfs:TransactionResponse version="1.1.0" xmlns:wfs="${WFS_11_NS}" xmlns:ogc="http://www.opengis.net/ogc">` +
    `<wfs:TransactionSummary><wfs:totalInserted>${s.inserted.length}</wfs:totalInserted><wfs:totalUpdated>${s.updated}</wfs:totalUpdated>` +
    `<wfs:totalDeleted>${s.deleted}</wfs:totalDeleted></wfs:TransactionSummary>` +
    `<wfs:TransactionResults/>` +
    results +
    `</wfs:TransactionResponse>\n`
  );
}

/** The WFS 1.0.0 answer: one InsertResult for each new feature, then a SUCCESS status. */
function buildResponse10(s: TransactionSummary): string {
  const inserts = s.inserted
    .map((i) => `<InsertResult${i.handle !== null ? ` handle="${escapeXml(i.handle)}"` : ''}><ogc:FeatureId fid="${escapeXml(i.rid)}"/></InsertResult>`)
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<WFS_TransactionResponse version="1.0.0" xmlns="${WFS_11_NS}" xmlns:ogc="http://www.opengis.net/ogc">` +
    inserts +
    `<TransactionResult><Status><SUCCESS/></Status></TransactionResult>` +
    `</WFS_TransactionResponse>\n`
  );
}
