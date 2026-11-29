// SPDX-License-Identifier: AGPL-3.0-or-later
import { SetMetadata } from '@nestjs/common';

/**
 * Marks a controller as the operator interface. These routes do not
 * take a user sign-in: the global user guard lets them through
 * untouched and the controller's own guard checks the operator
 * credential. A user JWT or API key sent to them is not read.
 */
export const OPERATOR_API_KEY = 'operatorApi';
export const OperatorApi = (): ClassDecorator => SetMetadata(OPERATOR_API_KEY, true);
