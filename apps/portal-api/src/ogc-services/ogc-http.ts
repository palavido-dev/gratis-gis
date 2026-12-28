// SPDX-License-Identifier: AGPL-3.0-or-later
import { Catch, UnauthorizedException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import { looksLikeApiKey } from '../auth/api-key-token.js';
import { currentHost } from '../common/tenant-host.js';
import { exceptionDocument, OgcServiceError, type OgcService } from './ogc-exception.js';

const SERVICE_PATH = /^\/api\/ogc\/(?:items\/[0-9a-f-]{36}\/)?(wms|wmts|wfs)(?:\/|$)/i;

/**
 * The signed-in service routes: /api/ogc/{wms,wmts,wfs} and
 * /api/ogc/items/<itemId>/{wms,wmts,wfs}. This is the only place HTTP
 * Basic credentials are read (see readOgcBasicKey).
 */
export function isOgcServicePath(path: string | undefined): boolean {
  return typeof path === 'string' && SERVICE_PATH.test(path);
}

/**
 * The personal API key in an `Authorization: Basic` header, or null.
 * Desktop GIS clients (ArcGIS Pro, GDAL, curl, QGIS's basic
 * authentication) send Basic: the user name is ignored and the
 * password is the key. Anything that is not a `ggk_` key is null, so a
 * real account password sent here is never looked at, and the key
 * path in the guard stays the one place a key is checked.
 */
export function readOgcBasicKey(header: unknown, path: string | undefined): string | null {
  if (!isOgcServicePath(path) || typeof header !== 'string') return null;
  if (!/^basic /i.test(header)) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return null;
  }
  const colon = decoded.indexOf(':');
  if (colon < 0) return null;
  const password = decoded.slice(colon + 1);
  return looksLikeApiKey(password) ? password : null;
}

/** 401 codes that a Basic login can never fix. A challenge for them makes clients prompt in a loop. */
const NO_CHALLENGE_CODES = new Set(['custom_host_credential_refused', 'custom_session_required', 'custom_origin_refused', 'org_mismatch']);

/**
 * Answer an unauthenticated request with a Basic challenge. ArcGIS Pro
 * and GDAL only send credentials after one, so without this they never
 * offer the key. The challenge goes only with a plain "no credentials"
 * 401: never on an organization's own domain, where every Authorization
 * header is refused by design, and never for an org mismatch.
 */
@Catch(UnauthorizedException)
export class OgcBasicChallengeFilter implements ExceptionFilter {
  catch(exception: UnauthorizedException, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const body = exception.getResponse();
    const code = typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : undefined;
    if (currentHost()?.custom === true) {
      res.status(401).json({
        statusCode: 401,
        code: typeof code === 'string' ? code : 'custom_host_credential_refused',
        message: "Desktop GIS connections use the portal's main address, not an organization's own domain.",
      });
      return;
    }
    if (typeof code === 'string' && NO_CHALLENGE_CODES.has(code)) {
      res.status(401).json(body);
      return;
    }
    res.status(401).setHeader('WWW-Authenticate', 'Basic realm="GratisGIS", charset="UTF-8"').json(body);
  }
}

/** Headers every service response carries, so a missed escape cannot become stored XSS. */
export function setOgcSecurityHeaders(res: Pick<Response, 'setHeader'>): void {
  res.setHeader('Content-Security-Policy', 'sandbox');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

/** Write an exception report for a service. */
export function sendOgcError(res: Response, err: OgcServiceError, service: OgcService, version?: string): void {
  const doc = exceptionDocument(err, service, version);
  setOgcSecurityHeaders(res);
  res.status(doc.status).type(doc.contentType).send(doc.body);
}

const xmlText = express.text({ type: ['text/xml', 'application/xml', 'application/*+xml'], limit: '1mb' });

/**
 * Text body parser for the service routes only. The app registers JSON
 * and form parsers globally; XML is accepted nowhere else. The 1 MB
 * limit is far under the 10 MB JSON one, and the global body read
 * deadline still applies.
 */
export function ogcXmlBody(req: Request, res: Response, next: NextFunction): void {
  // Nest mounts this under /api/*path, so inside the middleware req.path is
  // "/". The full path is in originalUrl.
  const full = (req.originalUrl ?? req.url ?? '').split('?')[0];
  if (!isOgcServicePath(full)) {
    next();
    return;
  }
  xmlText(req, res, next);
}

const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_SUCH_ITEM = '00000000-0000-0000-0000-000000000000';

/** The item the URL names, or undefined for the whole service. A malformed id matches nothing. */
export function itemScope(itemId: string | undefined): string | undefined {
  if (itemId === undefined) return undefined;
  return ITEM_ID.test(itemId) ? itemId : NO_SUCH_ITEM;
}
