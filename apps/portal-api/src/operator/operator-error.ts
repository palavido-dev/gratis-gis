// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException } from '@nestjs/common';

/**
 * An error the operator interface answers with, in one shape:
 * `{ "error": { "code": "...", "message": "..." } }`. The code is for
 * programs and does not change. The message is for people.
 */
export class OperatorError extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    super({ error: { code, message, ...extra } }, status);
  }
}
