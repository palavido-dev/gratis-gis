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
import { ArchiveError } from '../org-archive/archive-format.js';
import { ImportedInviteService } from '../admin/imported-invite.service.js';
import { ArchiveImportService } from '../org-archive/archive-importer.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { isMultiTenant } from '../common/tenancy.js';
import { CollectionGrantReportService } from '../data-layer/collection-grant-report.service.js';
import {
  CollectionLayerSwitchReportService,
  summarizeLayerSwitchReport,
} from '../data-layer/collection-layer-switch-report.service.js';
import { CollectionSharedFormKeyReportService } from '../data-layer/collection-shared-form-key-report.service.js';
import { CollectionSetterLimitReportService } from '../data-layer/collection-setter-limit-report.service.js';
import { FormsService } from '../forms/forms.service.js';
import { FormPhotoBackfillService } from '../data-layer/form-photo-backfill.service.js';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { AdminAuditService } from '../admin/admin-audit.service.js';
import {
  AuditRangeError,
  auditExportChunks,
  parseAuditRange,
  type AuditExportFormat,
} from '../admin/admin-audit-export.js';
import { PrismaService } from '../prisma/prisma.service.js';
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
  operator photos:register [--apply] [--again] [--max-items <n>]
  operator forms:repair-rows [--org <org id>] [--apply] [--form <form id>] [--days <n>] [--max <n>] [--after <position>]
  operator audit:export [--from <date>] [--to <date>] [--format csv|json] [--out <file>] [--org <org id>]
  operator collections:grant-report [--org <org id>]
  operator collections:layer-switch-report [--org <org id>]
  operator collections:setter-limit-report [--org <org id>]
  operator collections:shared-form-key-report [--org <org id>]
  operator org:import --archive <file.zip> [--into-org <org id>] [--apply] [--again] [--resume] [--json] [--work-dir <dir>]
                     [--invite [--no-setup-email]]

photos:register gives form photos saved before the registry existed (#1135)
their attachment rows. The server does this once by itself after an upgrade;
use this to check it (a dry run counts what is missing and writes nothing),
to re-run it, or to do it in steps with --max-items. Add --again to walk
every layer from the start instead of resuming. Works on any install.

forms:repair-rows finds form submissions whose repeating group entries are
missing from the form's linked layer, however old (the server repairs the last
seven days by itself). A dry run counts them and writes nothing. With --apply
it writes only entries that never existed in the layer: an entry someone
deleted stays deleted, and nothing is written under a main row that was
deleted. --days (default 365) limits how far back it looks, --max (default
1000) how many submissions it checks in one run. When a run stops at --max it
prints a position; pass it as --after to continue from there. It works inside
one organization: a hosted install needs --org, a single-org install uses its
only organization. It prints the organization's name first. A submission with
no main row in the layer at all is counted as parentNeverWritten; this command
does not write those. Works on any install.

audit:export writes the admin audit (the same events as Admin > Audit) for a
date range, oldest first, as CSV or JSON lines. A date alone covers the whole
day, UTC. Without --out it writes to standard output. On a single-org install
it uses the only organization; a hosted install needs --org. Works on any
install.

collections:grant-report lists map collections whose approved map layers the owner should check. It only
reads. Open each one, check its layers and save it as the owner. A single-org install uses its only
organization; a hosted install needs --org. Works on any install. It reads who shared the collection
and its map from the audit, which keeps a limited time; the command says how far back it can see.

collections:layer-switch-report lists, for each map collection, the layers crews can edit today and what the
map's "Editable in field deployments" switch says for each (true, false, or missing), whether the collection
lends on it (recorded) and how many edit shares its data layer has. It only reads and prints JSON, then a
count. A single-org install uses its only organization; a hosted install needs --org.
Works on any install.

collections:setter-limit-report lists the collections that lend less than before: their settings were last
chosen by someone other than the owner, and that person's edit right on a layer the collection uses is limited
to their own records or to an area. Nothing is switched off, except where that person's area differs from
another area that applies: closes: true means nobody can write on any recorded layer (the area differs from
the owner's, or from the area of every way crews reach the collection: each share, and the organization
tier when the collection is shared with the organization), and closesSome: true means some crew members
cannot write. The owner gets the whole lend back
by opening the collection settings and confirming them once. It only reads. A single-org install uses its
only organization; a hosted install needs --org. Works on any install.

collections:shared-form-key-report lists the collections where two or more layers have the same layer key and
a form is saved under that key. Every layer with that key shows the same form today, which may be wrong for
some of them. It only reads and prints JSON, then a count. A single-org install uses its only organization; a
hosted install needs --org. Works on any install.

org:create, org:list and org:get need GRATIS_TENANCY=multi and the same
environment as the API. org:import works on any install, including a
single-org one: it checks the archive, then prints what it would do. It
writes nothing until you add --apply. Without --into-org it uses the only
organization of a single-org install. An archive that this organization
already took in is refused unless you add --again. If an import is killed,
run the same command again: it removes what the killed run left, then
imports. With --apply --invite, people the archive created (they start
disabled, with no sign-in account) get a sign-in account, are enabled, and
are emailed to set a password; --no-setup-email skips the email, for an org
that signs in through SSO. A killed import of a different archive is listed in the report;
add --resume with --apply to remove what it left too.`;

function formatReport(r: import('../org-archive/archive-importer.js').ImportReport): string {
  const c = r.willCreate;
  const out: string[] = [
    r.dryRun ? 'DRY RUN. Nothing was written. Add --apply to import.' : 'IMPORT DONE.',
    '',
    `Archive: ${r.archive.sourceOrg.name} (${r.archive.sourceOrg.slug}), format ${r.archive.version}, made ${r.archive.createdAt}`,
    `Target:  ${r.target.name} (${r.target.slug}), ${r.target.tenancy}-org install, ${r.target.itemsBefore} item(s) now`,
    `Checks:  ${r.checksums.filesChecked} files, all checksums match`,
    '',
    r.dryRun ? 'Would create:' : 'Created:',
    `  ${c.users} people (${r.usersCreatedDisabled} disabled until invited), ${c.groups} groups, ${c.groupMembers} group memberships`,
    ...(r.serviceAccountsNeedKeys > 0 ? [`  ${r.serviceAccountsNeedKeys} service accounts came in without keys (keys are not kept in an archive): make new ones.`] : []),
    `  ${c.items} items, ${c.layers} layers, ${c.features} features`,
    `  ${c.attachments} attachments, ${c.objects} stored files (${c.objectBytes} bytes), ${c.mapIcons} map icons`,
    `  ${c.shares} shares, ${c.commentThreads} comment threads, ${c.formSubmissions} form answers`,
    '',
    `Matched to existing: ${r.matched.users} people by email, ${r.matched.starterItems} built-in starter items`,
    `Id clashes remapped: ${r.idClashes.items} items, ${r.idClashes.groups} groups, ${r.idClashes.users} people; ${r.renamedUsernames} usernames renamed`,
    `Organization settings: ${r.organizationSettings.applied ? 'applied' : 'kept'}. ${r.organizationSettings.reason}`,
  ];
  if (r.skipped.length > 0) {
    out.push('', 'Not imported:');
    for (const s of r.skipped) out.push(`  ${s.count > 0 ? `${s.count} ` : ''}${s.what}: ${s.why}`);
  }
  if (r.warnings.length > 0) {
    out.push('', 'Warnings:');
    for (const w of r.warnings.slice(0, 50)) out.push(`  ${w}`);
    if (r.warnings.length > 50) out.push(`  ...and ${r.warnings.length - 50} more (use --json).`);
  }
  if (r.result) out.push('', `Features loaded: ${r.result.featuresLoaded}`);
  return out.join('\n');
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  if (!isMultiTenant() && command !== 'org:import' && command !== 'photos:register' && command !== 'audit:export' && command !== 'collections:grant-report' && command !== 'collections:layer-switch-report' && command !== 'collections:setter-limit-report' && command !== 'collections:shared-form-key-report' && command !== 'forms:repair-rows') {
    console.error('This install is not set to serve many organizations (GRATIS_TENANCY=multi).');
    return 2;
  }
  // No schedules or workers: this is a one-off command.
  process.env.ENABLE_CRONS = 'false';
  // The server's own one-time form photo job must not start beside this command.
  process.env.FORM_PHOTO_BACKFILL = 'off';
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
    if (command === 'photos:register') {
      const { values } = parseArgs({
        args: rest,
        options: {
          apply: { type: 'boolean' },
          again: { type: 'boolean' },
          'max-items': { type: 'string' },
        },
      });
      const maxItems = values['max-items'] === undefined ? undefined : Number(values['max-items']);
      if (maxItems !== undefined && (!Number.isInteger(maxItems) || maxItems < 1)) {
        console.error('--max-items needs a positive whole number');
        return 2;
      }
      const summary = await app.get(FormPhotoBackfillService).run({
        dryRun: values.apply !== true,
        ...(values.again === true ? { force: true } : {}),
        ...(maxItems !== undefined ? { maxItems } : {}),
        log: (m) => console.error(m),
      });
      console.log(JSON.stringify(summary, null, 2));
      if (values.apply !== true)
        console.error('Dry run: nothing was written. Add --apply to register the photos.');
      return 0;
    }
    if (command === 'collections:grant-report') {
      const { values } = parseArgs({ args: rest, options: { org: { type: 'string' } } });
      let orgId = values.org;
      if (!orgId) {
        if (isMultiTenant()) {
          console.error('This install serves many organizations. Name one with --org <org id>.');
          return 2;
        }
        const orgs = await app.get(PrismaService).organization.findMany({ select: { id: true }, take: 2 });
        if (orgs.length !== 1) {
          console.error('Could not tell which organization to report on. Name one with --org <org id>.');
          return 2;
        }
        orgId = orgs[0]!.id;
      }
      const target = orgId;
      const reporter = app.get(CollectionGrantReportService);
      const rows = await runAsOrg(target, () => reporter.report(target));
      const window = await runAsOrg(target, () => reporter.historyWindow(target));
      console.log(JSON.stringify(rows, null, 2));
      console.error(`${rows.length} collection(s) to look at. Nothing was changed.`);
      console.error(
        window.oldest
          ? `Sharing changes can be seen back to ${window.oldest.toISOString().slice(0, 10)}. The audit keeps ${window.retentionDays} days, so shares removed before that are not seen. This can miss access given in ways the log does not record.`
          : `No sharing history is recorded. The audit keeps ${window.retentionDays} days. This can miss access given in ways the log does not record.`,
      );
      return 0;
    }
    if (command === 'collections:layer-switch-report' || command === 'collections:setter-limit-report' || command === 'collections:shared-form-key-report') {
      const { values } = parseArgs({ args: rest, options: { org: { type: 'string' } } });
      let orgId = values.org;
      if (!orgId) {
        if (isMultiTenant()) {
          console.error('This install serves many organizations. Name one with --org <org id>.');
          return 2;
        }
        const orgs = await app.get(PrismaService).organization.findMany({ select: { id: true }, take: 2 });
        if (orgs.length !== 1) {
          console.error('Could not tell which organization to report on. Name one with --org <org id>.');
          return 2;
        }
        orgId = orgs[0]!.id;
      }
      const target = orgId;
      if (command === 'collections:layer-switch-report') {
        const reporter = app.get(CollectionLayerSwitchReportService);
        const rows = await runAsOrg(target, () => reporter.report(target));
        const sum = summarizeLayerSwitchReport(rows);
        console.log(JSON.stringify(rows, null, 2));
        console.error(
          `${sum.collections} map collection(s), ${sum.lending} that lend the owner's right. ` +
            `${sum.editableSwitchFalse + sum.editableSwitchMissing} of ${sum.editableLayers} layer(s) crews can edit today are not marked editable on the map (${sum.editableSwitchFalse} switched off, ${sum.editableSwitchMissing} with no value), in ${sum.collectionsWithSwitchOff} collection(s). Nothing was changed.`,
        );
        return 0;
      }
      if (command === 'collections:shared-form-key-report') {
        const reporter = app.get(CollectionSharedFormKeyReportService);
        const rows = await runAsOrg(target, () => reporter.report(target));
        console.log(JSON.stringify(rows, null, 2));
        console.error(
          `${rows.length} layer key(s) shared by two or more layers with a form saved under it, in ${new Set(rows.map((r) => r.collectionId)).size} collection(s). Nothing was changed.`,
        );
        return 0;
      }
      const reporter = app.get(CollectionSetterLimitReportService);
      const rows = await runAsOrg(target, () => reporter.report(target));
      console.log(JSON.stringify(rows, null, 2));
      console.error(
        `${rows.length} collection(s) lend less than before, ${rows.filter((r) => r.closes).length} of them would close completely and ${rows.filter((r) => r.closesSome).length} would close for some people. Nothing was changed.`,
      );
      return 0;
    }
    if (command === 'forms:repair-rows') {
      const { values } = parseArgs({
        args: rest,
        options: {
          apply: { type: 'boolean' },
          form: { type: 'string' },
          days: { type: 'string' },
          max: { type: 'string' },
          org: { type: 'string' },
          after: { type: 'string' },
        },
      });
      const whole = (v: string | undefined, name: string): number | undefined | 'bad' => {
        if (v === undefined) return undefined;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) {
          console.error(`--${name} needs a positive whole number`);
          return 'bad';
        }
        return n;
      };
      const days = whole(values.days, 'days');
      const max = whole(values.max, 'max');
      if (days === 'bad' || max === 'bad') return 2;
      if (values.form !== undefined && !/^[0-9a-f-]{36}$/i.test(values.form)) {
        console.error('--form needs a form item id');
        return 2;
      }
      let orgId = values.org;
      if (!orgId) {
        if (isMultiTenant()) {
          console.error('This install serves many organizations. Name one with --org <org id>.');
          console.error(USAGE.split('\n').find((l) => l.includes('forms:repair-rows')) ?? '');
          return 2;
        }
        const orgs = await app.get(PrismaService).organization.findMany({ select: { id: true }, take: 2 });
        if (orgs.length !== 1) {
          console.error('Could not tell which organization to repair. Name one with --org <org id>.');
          return 2;
        }
        orgId = orgs[0]!.id;
      } else if (!/^[0-9a-f-]{36}$/i.test(orgId)) {
        console.error('--org needs an organization id');
        return 2;
      }
      let summary;
      try {
        summary = await runAsSystem('operator:forms-repair-rows', () =>
        app.get(FormsService).repairRepeatRows({
          apply: values.apply === true,
          orgId: orgId!,
          ...(values.after !== undefined ? { after: values.after } : {}),
          ...(values.form !== undefined ? { formId: values.form } : {}),
          ...(days !== undefined ? { days } : {}),
          ...(max !== undefined ? { max } : {}),
          log: (m) => console.error(m),
        }),
        );
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 2;
      }
      console.log(JSON.stringify(summary, null, 2));
      if (summary.next)
        console.error(`Stopped at --max. Continue with: --after ${summary.next}`);
      if (summary.parentNeverWritten > 0)
        console.error(
          `${summary.parentNeverWritten} submission(s) have no main row in the layer at all. This command does not write those; they need a full mirror.`,
        );
      if (values.apply !== true)
        console.error('Dry run: nothing was written. Add --apply to write the missing entries.');
      return summary.failed > 0 ? 1 : 0;
    }
    if (command === 'audit:export') {
      const { values } = parseArgs({
        args: rest,
        options: {
          from: { type: 'string' },
          to: { type: 'string' },
          format: { type: 'string' },
          out: { type: 'string' },
          org: { type: 'string' },
        },
      });
      if (values.format !== undefined && values.format !== 'csv' && values.format !== 'json') {
        console.error('--format must be csv or json');
        return 2;
      }
      const format: AuditExportFormat = values.format === 'json' ? 'json' : 'csv';
      let range;
      try {
        range = parseAuditRange(values.from, values.to);
      } catch (err) {
        if (err instanceof AuditRangeError) {
          console.error(err.message);
          return 2;
        }
        throw err;
      }
      let orgId = values.org;
      if (!orgId) {
        if (isMultiTenant()) {
          console.error('This install serves many organizations. Name one with --org <org id>.');
          return 2;
        }
        const orgs = await app.get(PrismaService).organization.findMany({ select: { id: true }, take: 2 });
        if (orgs.length !== 1) {
          console.error('Could not tell which organization to export. Name one with --org <org id>.');
          return 2;
        }
        orgId = orgs[0]!.id;
      }
      const sink = values.out ? createWriteStream(values.out, { mode: 0o600 }) : process.stdout;
      const audit = app.get(AdminAuditService);
      const writeAll = async () => {
        for await (const chunk of auditExportChunks(audit, orgId, range, format)) {
          if (!sink.write(chunk)) await once(sink, 'drain');
        }
      };
      await runAsOrg(orgId, writeAll);
      if (values.out) {
        await new Promise<void>((resolve, reject) => {
          sink.once('error', reject);
          sink.end(() => resolve());
        });
        console.error(`Wrote ${values.out}`);
      }
      return 0;
    }
    if (command === 'org:import') {
      const { values } = parseArgs({
        args: rest,
        options: {
          archive: { type: 'string' },
          'into-org': { type: 'string' },
          apply: { type: 'boolean' },
          again: { type: 'boolean' },
          resume: { type: 'boolean' },
          json: { type: 'boolean' },
          'work-dir': { type: 'string' },
          invite: { type: 'boolean' },
          'no-setup-email': { type: 'boolean' },
        },
      });
      if (!values.archive) {
        console.error(USAGE);
        return 2;
      }
      const report = await app.get(ArchiveImportService).run({
        archivePath: values.archive,
        apply: values.apply === true,
        ...(values.again === true ? { allowRepeat: true } : {}),
        ...(values.resume === true ? { resume: true } : {}),
        ...(values['into-org'] ? { intoOrgId: values['into-org'] } : {}),
        ...(values['work-dir'] ? { workDir: values['work-dir'] } : {}),
        log: (m) => console.error(m),
      });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
      if (values.invite === true && !report.dryRun) {
        const org = { id: report.target.orgId, slug: report.target.slug };
        const results = await runAsOrg(org.id, () =>
          app.get(ImportedInviteService).inviteAllWaiting(org, {
            sendSetupEmail: values['no-setup-email'] !== true,
            actorUserId: null,
          }),
        );
        const count = (o: string) => results.filter((r) => r.outcome === o).length;
        console.error(
          `Invited ${count('invited')} of ${results.length} people ` +
            `(${results.filter((r) => r.emailSent === false).length} setup email(s) not sent). ` +
            `Not invited: ${results.filter((r) => r.outcome !== 'invited').length}.`,
        );
        for (const r of results) {
          if (r.outcome !== 'invited') console.error(`  ${r.username}: ${r.outcome}`);
        }
      } else if (values.invite === true) {
        console.error('Dry run: nobody was invited. Add --apply with --invite to invite.');
      }
      return 0;
    }
    console.error(`Unknown command: ${command}\n${USAGE}`);
    return 2;
  } catch (e) {
    if (e instanceof ArchiveError) {
      console.error(`${e.message}`);
      return 1;
    }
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
