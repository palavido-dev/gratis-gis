// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { StorageModule } from '../storage/storage.module.js';
import { OrgExportCoreModule } from './org-export-core.module.js';
import { OrgExportController } from './org-export.controller.js';

/**
 * API side of data exports (#869): queue an export, follow its
 * progress, get a short-lived download link. The build itself is in
 * OrgExportWorkerModule, which only the worker container loads.
 */
@Module({
  imports: [StorageModule, OrgExportCoreModule],
  controllers: [OrgExportController],
})
export class OrgExportModule {}
