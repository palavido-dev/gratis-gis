// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AssistantEditModule } from './assistant-edit.module.js';
import { AssistantEditWorker } from './assistant-edit.worker.js';

/** Worker side of assistant bulk edits. Only the portal-worker process loads this, so API replicas run no poll loop. */
@Module({
  imports: [AssistantEditModule],
  providers: [AssistantEditWorker],
})
export class AssistantEditWorkerModule {}
