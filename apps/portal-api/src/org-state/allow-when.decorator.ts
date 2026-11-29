// SPDX-License-Identifier: AGPL-3.0-or-later
import { SetMetadata } from '@nestjs/common';

export const ALLOW_WHEN_READ_ONLY_KEY = 'orgStateAllowWhenReadOnly';
export const ALLOW_WHEN_SUSPENDED_KEY = 'orgStateAllowWhenSuspended';

/**
 * A route that stays open while the org is `read_only`, though it is
 * not a GET: export, deleting your own data, sign-out, profile, and
 * POST routes that only read (a search body, a query).
 *
 * Every route that is not a plain read must be classified in the
 * isolation route table (`readOnly` column), and a test keeps this
 * decorator and that table in agreement.
 */
export const AllowWhenReadOnly = () => SetMetadata(ALLOW_WHEN_READ_ONLY_KEY, true);

/**
 * A route an org admin may still use while the org is `suspended`:
 * the data export and the notice the web app shows. Implies nothing
 * else; a suspended org reads and writes nothing.
 */
export const AllowWhenSuspended = () => SetMetadata(ALLOW_WHEN_SUSPENDED_KEY, true);
