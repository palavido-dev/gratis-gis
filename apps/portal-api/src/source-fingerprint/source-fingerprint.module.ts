// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { ItemsModule } from '../items/items.module.js';
import { SourceFingerprintController } from './source-fingerprint.controller.js';
import { SourceFingerprintService } from './source-fingerprint.service.js';

@Module({
  imports: [ItemsModule],
  controllers: [SourceFingerprintController],
  providers: [SourceFingerprintService],
})
export class SourceFingerprintModule {}
