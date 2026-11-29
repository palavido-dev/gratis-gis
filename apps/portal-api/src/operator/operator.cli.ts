// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Command line for the operator, built on the same service the HTTP
// interface uses. Run after `pnpm build`:
//
//   GRATIS_TENANCY=multi node dist/operator/operator.cli.js org:create \
//     --slug acme --name "Acme" --owner-email owner@acme.example --owner-name "Olivia Owner"
//
// It makes the same org the HTTP call would. Run it again with the
// same --slug and --owner-email and it continues a setup that stopped.

import 'reflect-metadata';
import { parseArgs } from 'node:util';

import { NestFactory } from '@nestjs/core';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';

import { AppModule } from '../app.module.js';
import { isMultiTenant } from '../common/tenancy.js';
import { createInputFrom } from './create-input.js';
import { CreateOrgDto } from './operator.dto.js';
import { OperatorError } from './operator-error.js';
import { OperatorOrgsService } from './operator-orgs.service.js';
import { ProvisioningService } from './provisioning.service.js';

const USAGE = `Usage:
  operator org:create --slug <slug> --name <name> --owner-email <email> --owner-name <name>
                      [--region <r>] [--plan <p>] [--external-ref <ref>]
                      [--time-zone <IANA zone>] [--start-state trial|active] [--key <idempotency key>]
  operator org:list
  operator org:get <org id>

Needs GRATIS_TENANCY=multi and the same environment as the API.`;

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  if (!isMultiTenant()) {
    console.error('This install is not set to serve many organizations (GRATIS_TENANCY=multi).');
    return 2;
  }
  // No schedules or workers: this is a one-off command.
  process.env.ENABLE_CRONS = 'false';
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    if (command === 'org:create') {
      const { values } = parseArgs({
        args: rest,
        options: {
          slug: { type: 'string' },
          name: { type: 'string' },
          'owner-email': { type: 'string' },
          'owner-name': { type: 'string' },
          region: { type: 'string' },
          plan: { type: 'string' },
          'external-ref': { type: 'string' },
          'time-zone': { type: 'string' },
          'start-state': { type: 'string' },
          key: { type: 'string' },
        },
      });
      const dto = plainToInstance(CreateOrgDto, {
        slug: values.slug,
        name: values.name,
        ownerEmail: values['owner-email'],
        ownerName: values['owner-name'],
        region: values.region,
        plan: values.plan,
        externalRef: values['external-ref'],
        timeZone: values['time-zone'],
        startState: values['start-state'],
      });
      const problems = await validate(dto, { whitelist: true, forbidUnknownValues: true });
      if (problems.length > 0) {
        for (const p of problems) {
          console.error(`${p.property}: ${Object.values(p.constraints ?? {}).join('; ')}`);
        }
        console.error(USAGE);
        return 2;
      }
      const input = createInputFrom(dto);
      const key = values.key ?? `cli-${input.slug}-${input.ownerEmail}`;
      const out = await app.get(ProvisioningService).createOrg(key, input, 'cli');
      console.log(JSON.stringify(out.body, null, 2));
      return 0;
    }
    if (command === 'org:list') {
      console.log(JSON.stringify(await app.get(OperatorOrgsService).list({ limit: 200 }), null, 2));
      return 0;
    }
    if (command === 'org:get') {
      const id = rest[0];
      if (!id) {
        console.error(USAGE);
        return 2;
      }
      console.log(JSON.stringify(await app.get(OperatorOrgsService).detail(id), null, 2));
      return 0;
    }
    console.error(`Unknown command: ${command}\n${USAGE}`);
    return 2;
  } catch (e) {
    if (e instanceof OperatorError) {
      console.error(JSON.stringify(e.getResponse(), null, 2));
      return 1;
    }
    throw e;
  } finally {
    await app.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
