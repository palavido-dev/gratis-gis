// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { EngineModule } from '../engine/engine.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { ArchiveImportService } from './archive-importer.js';

/**
 * The organization archive importer (RB-20). Loaded by the API module
 * graph so the operator command line can reach it. The archive is
 * built by the export worker (see org-export).
 */
@Module({
  imports: [PrismaModule, StorageModule, EngineModule],
  providers: [ArchiveImportService],
  exports: [ArchiveImportService],
})
export class OrgArchiveModule {}
