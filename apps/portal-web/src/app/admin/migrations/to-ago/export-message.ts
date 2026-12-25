// SPDX-License-Identifier: AGPL-3.0-or-later
import { exportAgoCodeForSentence, type StoredExportAgoMessage } from '@gratis-gis/shared-types';

type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * A message the export wrote on the server (#958), in the page's language.
 *
 * New reports hold a code and its values: the page translates them. A report
 * saved before that held plain English sentences, which are shown as written,
 * and so is a code this page does not know (the stored sentence is the
 * fallback). `scope` is the layer, web map or file the message is about.
 */
export function exportMessageText(t: Translate, message: StoredExportAgoMessage): string {
  if (typeof message === 'string') return message;
  if (message.code === 'raw') return message.text;
  const key = `adminExportAgo.msg.${message.code}`;
  const body = t(key, message.params);
  // `t` hands back the key itself when no catalog has it.
  if (body === key) return message.text;
  return message.scope ? `${message.scope}: ${body}` : body;
}

/**
 * The text a job ended with. The server keeps it as one string; the few fixed
 * sentences it writes are translated, anything else (a reason ArcGIS gave) is
 * shown as written.
 */
export function jobErrorText(t: Translate, errorMessage: string): string {
  const code = exportAgoCodeForSentence(errorMessage);
  return code ? t(`adminExportAgo.msg.${code}`) : errorMessage;
}
