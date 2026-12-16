// SPDX-License-Identifier: AGPL-3.0-or-later
import { escapeXml } from './ogc-xml.js';

export type OgcService = 'WMS' | 'WMTS' | 'WFS';

/** Codes from OWS Common 1.1, WFS 2.0, WMTS 1.0 and WMS 1.3. */
export type OgcExceptionCode =
  | 'OperationNotSupported'
  | 'OperationParsingFailed'
  | 'MissingParameterValue'
  | 'InvalidParameterValue'
  | 'VersionNegotiationFailed'
  | 'InvalidUpdateSequence'
  | 'OptionNotSupported'
  | 'NoApplicableCode'
  | 'OperationProcessingFailed'
  | 'TileOutOfRange'
  | 'InvalidFormat'
  | 'InvalidCRS'
  | 'LayerNotDefined'
  | 'StyleNotDefined'
  | 'LayerNotQueryable'
  | 'InvalidPoint'
  | 'CurrentUpdateSequence'
  | 'MissingDimensionValue'
  | 'InvalidDimensionValue';

/** The HTTP status OWS Common asks for each code. */
export function ogcStatus(code: OgcExceptionCode): number {
  switch (code) {
    case 'OperationNotSupported':
    case 'OptionNotSupported':
      return 501;
    case 'NoApplicableCode':
      return 500;
    case 'TileOutOfRange':
      return 400;
    default:
      return 400;
  }
}

/** Thrown by service code; the controller turns it into an exception report. */
export class OgcServiceError extends Error {
  readonly status: number;
  constructor(
    readonly code: OgcExceptionCode,
    message: string,
    readonly locator?: string,
    status?: number,
  ) {
    super(message);
    this.name = 'OgcServiceError';
    this.status = status ?? ogcStatus(code);
  }
}

export interface OgcExceptionDoc {
  status: number;
  contentType: string;
  body: string;
}

/**
 * The exception report for a service and version. WMS has its own
 * ServiceExceptionReport (1.1.1 without a namespace, 1.3.0 in the OGC
 * one); WFS and WMTS use the OWS Common ExceptionReport.
 */
export function exceptionDocument(err: OgcServiceError, service: OgcService, version?: string): OgcExceptionDoc {
  const msg = escapeXml(err.message);
  const locator = err.locator !== undefined ? ` locator="${escapeXml(err.locator)}"` : '';
  if (service === 'WMS') {
    const v = version === '1.1.1' ? '1.1.1' : '1.3.0';
    const ns = v === '1.3.0' ? ' xmlns="http://www.opengis.net/ogc"' : '';
    // 1.1.1 has its own code for a bad coordinate system and its own media type.
    const code = v === '1.1.1' && err.code === 'InvalidCRS' ? 'InvalidSRS' : err.code;
    return {
      status: err.status,
      contentType: v === '1.1.1' ? 'application/vnd.ogc.se_xml; charset=utf-8' : 'text/xml; charset=utf-8',
      body:
        `<?xml version="1.0" encoding="UTF-8"?>\n<ServiceExceptionReport version="${v}"${ns}>` +
        `<ServiceException code="${code}"${locator}>${msg}</ServiceException></ServiceExceptionReport>\n`,
    };
  }
  const v = service === 'WFS' ? '2.0.0' : '1.1.0';
  return {
    status: err.status,
    contentType: 'text/xml; charset=utf-8',
    body:
      `<?xml version="1.0" encoding="UTF-8"?>\n<ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1" version="${v}" xml:lang="en">` +
      `<ows:Exception exceptionCode="${err.code}"${locator}><ows:ExceptionText>${msg}</ows:ExceptionText></ows:Exception></ows:ExceptionReport>\n`,
  };
}
