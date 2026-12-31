// SPDX-License-Identifier: AGPL-3.0-or-later
import { describeObjectAnswer, describeUnknownObject } from './answer-object-text.js';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Item } from '@prisma/client';
import { outsideNarrowed, validate, withEvaluationClock } from '@gratis-gis/form-schema';
import {
  collectRetainedAnswers,
  readRetiredIds,
  RETAINED_KEY,
  REVIEW_KEY,
} from './submission-orphans.js';
import { isKeyOfKind, keyMayBelongToOrg } from '../storage/object-keys.js';
import { calculatedQuestionIds } from '../data-layer/calculated-questions.js';
import type { FormSchema, Response as FormResponse } from '@gratis-gis/form-schema';

import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { DataLayerAttachmentsService } from '../data-layer/attachments.service.js';
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { inCallerOrgOrNotFound } from '../common/org-not-found.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { SharingService } from '../items/sharing.service.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { dataLayerScope } from '../engine/data-layer.js';
import {
  formatSubmissionReceipt,
  receiptFilename,
  renderSubmissionPdf,
  ReceiptTextUnsupportedError,
  type SubmissionReceipt,
} from './submission-pdf.js';
import { cleanSubmission } from './submission-clean.js';
import { isPlainEmailAddress } from '../notifications/email-address.js';
import { formExtraRecipients } from './form-notify-limits.js';
import { mapAnswerPhrase, responseValueToGeoJson } from './map-answer-geo.js';
import { RunAsSystem } from '../common/tenant-context.js';

/**
 * Persistence and access control for form submissions (#131).
 *
 * Idempotency: writes go through `upsert` keyed on (formId, clientId)
 * so a re-drained offline queue is a no-op rather than a duplicate.
 *
 * Access control today:
 *   - The respondent must be able to see the form item (either by
 *     ownership, by share, or by org-wide access). We piggyback on
 *     the existing item visibility rules: if you can read the form,
 *     you can submit to it. Phase 2 introduces explicit "respondent"
 *     vs "viewer" share tiers.
 *   - Listing submissions requires either ownership of the form or
 *     org-admin role.
 */
/** How often a leader looks for submissions the mirror did not land. */
const MIRROR_REPAIR_MS = 60_000;
/** Submissions repaired per tick. */
const MIRROR_REPAIR_BATCH = 20;
/** Candidates read per tick, so rows still backing off do not fill the batch. */
const MIRROR_REPAIR_SCAN = 200;
/**
 * Only submissions this recent are repaired. The pass exists to catch
 * a mirror that failed at submit time, not to backfill a layer that was
 * linked to a form long after its submissions came in.
 */
const MIRROR_REPAIR_WINDOW_DAYS = 7;
/** First retry delay for a submission the repair could not mirror. */
const MIRROR_REPAIR_BACKOFF_MS = 5 * 60_000;
/** Longest wait between repair attempts for one submission. */
const MIRROR_REPAIR_BACKOFF_MAX_MS = 6 * 60 * 60_000;

@Injectable()
export class FormsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(FormsService.name);
  private repairTimer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  /**
   * Submissions the repair failed to mirror, with when to try again.
   * In memory on purpose: a restart or a leader change retries them
   * once more, and a submission that keeps failing backs off instead
   * of holding a batch slot every minute.
   */
  private readonly repairBackoff = new Map<
    string,
    { failures: number; nextAt: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly dataLayerFeatures: DataLayerFeaturesService,
    private readonly dataLayerAttachments: DataLayerAttachmentsService,
    private readonly sharing: SharingService,
    private readonly authSync: AuthSyncService,
    @Optional() private readonly leader?: LeaderElectionService,
  ) {}

  /**
   * Own the interval here. Leadership can move, so the tick itself
   * checks shouldRun() instead of deciding once at boot. The timer
   * is unref'd so a test process that constructs the service and
   * starts it does not hold the event loop open.
   */
  // The repair timer started here inherits this system context.
  @RunAsSystem('cron:form-mirror-repair')
  onApplicationBootstrap(): void {
    this.repairTimer = setInterval(() => {
      void this.repairSafely();
    }, MIRROR_REPAIR_MS);
    this.repairTimer.unref?.();
    void this.repairSafely();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    if (this.repairTimer) clearInterval(this.repairTimer);
    this.repairTimer = null;
  }

  private async repairSafely(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.reconcileFormMirrors();
    } catch (err) {
      this.log.warn(
        `form mirror repair tick failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  /** Fetch the form item, gating by visibility for the caller. Used
   *  to look up the orgId we'll stamp on the submission. Returns
   *  `data` so submit() can read linkedLayerId / linkedLayerKey for
   *  the paired-data_layer mirror write (#281e).
   *
   *  Access is the same read rule every other item route uses
   *  (SharingService.canRead), so an expired share or a trashed form
   *  grants nothing here either. The org check stays on top of it:
   *  a public form from another org is readable, but submissions are
   *  only taken from members of the form's own org. A form of another
   *  org answers exactly like a form that does not exist. */
  private async getVisibleForm(formId: string, user: AuthUser): Promise<Item> {
    const found = await this.prisma.item.findFirst({ where: { id: formId } });
    const item = inCallerOrgOrNotFound(
      found && found.type === 'form' && found.deletedAt === null ? found : null,
      user,
      'Form not found.',
    );
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: item.id },
    });
    if (!this.sharing.canRead(user, item, shares)) {
      throw new ForbiddenException('You do not have access to this form.');
    }
    return item;
  }

  async submit(
    formId: string,
    user: AuthUser,
    dto: {
      clientId: string;
      schemaVersion: number;
      response: Record<string, unknown>;
      capturedAt: string;
      utcOffsetMinutes?: number;
    },
  ): Promise<{ id: string; created: boolean }> {
    const form = await this.getVisibleForm(formId, user);
    const captured = new Date(dto.capturedAt);
    if (Number.isNaN(captured.getTime())) {
      throw new ForbiddenException('Invalid capturedAt.');
    }

    // Idempotent re-drain short-circuit. A row already stored under
    // (formId, clientId) means the server accepted this capture in a
    // previous drain; return it without re-validating. The schema
    // may have changed since acceptance (an author adding a required
    // question, say), and retroactively rejecting an already-durable
    // row would wedge the client's offline outbox in a permanent
    // retry loop against data that is already saved.
    const existing = await this.prisma.formSubmission.findFirst({
      where: { formId: form.id, clientId: dto.clientId },
      select: { id: true },
    });
    if (existing) {
      return { id: existing.id, created: false };
    }

    // Server-side validation with the SAME evaluator the browser
    // runtime uses (the one-source-of-truth promise in
    // @gratis-gis/form-schema). Until this landed, the server
    // accepted any JSON object as a submission: required fields,
    // constraints, and type checks only existed client-side, so a
    // stale tab or a hand-crafted POST could store rows the form's
    // own rules reject. There is no draft / partial-save path to
    // preserve: the runtime always validates + prunes before its
    // single POST endpoint, so every request here claims to be a
    // complete submission.
    const schema = readFormSchema(form.data);
    if (!schema) {
      throw new BadRequestException(
        'This form has no saved schema; it cannot accept submissions.',
      );
    }
    if (dto.schemaVersion !== schema.schemaVersion) {
      throw new BadRequestException(
        `Submission was captured against schema version ${dto.schemaVersion}, ` +
          `but the form's current schema version is ${schema.schemaVersion}. ` +
          'Re-open the form to pick up the latest version and try again.',
      );
    }
    // Recompute calculated answers and drop everything the form would
    // not have sent: answers to questions hidden by their rules, and
    // keys that match no question. Validation skips both, so storing
    // the raw body would let a stale tab or a hand-crafted POST put
    // unchecked values into the submission, the paired layer and the
    // receipt email. The browser runtime does the same before it posts.
    // today() and now() mean the moment of capture, in the
    // respondent's time zone when the client says it. With this
    // server's clock (UTC, at upload time) a valid "not before
    // today" answer failed, and every offline capture synced after
    // midnight failed again on each retry.
    const offset =
      typeof dto.utcOffsetMinutes === 'number' &&
      Number.isInteger(dto.utcOffsetMinutes) &&
      Math.abs(dto.utcOffsetMinutes) <= 14 * 60
        ? dto.utcOffsetMinutes
        : 0;
    const { response: cleanedResponse, validation } = withEvaluationClock(
      { now: captured, utcOffsetMinutes: offset },
      () => {
        const cleaned = cleanSubmission(schema, dto.response as FormResponse);
        return { response: cleaned, validation: validate(schema, cleaned) };
      },
    );
    // Answers to questions the form no longer has are kept with the
    // response instead of being dropped (see submission-orphans.ts).
    const retained = collectRetainedAnswers(
      schema,
      dto.response as Record<string, unknown>,
      readRetiredIds(form.data),
    );
    // An answer outside its narrowed choice list means the list or filter
    // changed while the phone was offline. Never refuse for that: accept the
    // record and flag it for review (the offline queue must not be stranded).
    const outside = outsideNarrowed(schema, cleanedResponse);
    const withKept: Record<string, unknown> = retained
      ? { ...cleanedResponse, [RETAINED_KEY]: retained }
      : cleanedResponse;
    const response: Record<string, unknown> =
      outside.length > 0 ? { ...withKept, [REVIEW_KEY]: { narrowedOutside: outside } } : withKept;
    if (!validation.ok) {
      const details = validation.errors
        .map((e) => `${e.questionId}: ${e.message}`)
        .join('; ');
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: `Submission failed validation: ${details}`,
        // Structured copy so the runtime can map errors back onto
        // fields instead of parsing the message string.
        fieldErrors: validation.errors,
      });
    }

    // The attachment keys this submitter was issued, checked now while
    // the upload grants are live. The repair pass may run after they
    // are pruned and re-registers only these; a key the client named
    // but was not issued is still stored in the answers, but never
    // registered on a layer by repair.
    // Includes files kept from removed questions: this list is what
    // lets the owner open them later (keptFile).
    const verifiedAttachmentKeys = await this.grantedAttachmentKeys(user.id, response);

    // Plain insert, so only the request that actually wrote the row
    // counts as created. Two copies of one capture racing (two tabs
    // draining the same outbox, or a retry after a timeout) used to
    // both pass the check above and both look "just created", which
    // sent every notification twice. The loser now hits the unique
    // key and answers like an idempotent re-drain.
    let result: { id: string };
    try {
      result = await this.prisma.formSubmission.create({
        data: {
          formId: form.id,
          orgId: form.orgId,
          clientId: dto.clientId,
          schemaVersion: dto.schemaVersion,
          response: response as Prisma.InputJsonValue,
          submittedBy: user.id,
          capturedAt: captured,
          verifiedAttachmentKeys,
        },
        select: { id: true },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.formSubmission.findFirst({
          where: { formId: form.id, clientId: dto.clientId },
          select: { id: true },
        });
        if (winner) return { id: winner.id, created: false };
      }
      throw err;
    }
    // form_submission_received fan-out (#229). Only fire on real
    // first-write so a re-drained offline queue doesn't re-spam the
    // form owner. Recipient for v1 is the form item's owner; per-
    // recipient lists land with the Phase B template editor. Fire-
    // and-forget so an SMTP outage never rolls back the submission
    // the user just made.
    void this.notifyFormSubmissionReceived({
      formId: form.id,
      formTitle: form.title ?? 'Form',
      formOwnerId: form.ownerId,
      formData: form.data,
      submissionId: result.id,
      submitter: user,
      response,
    });
    // Mirror the submission into the paired data_layer (#281e).
    // V1 stores everything under `properties` on the layer's
    // submissions sublayer (one row per submission). This gives
    // the form a real, queryable, map-friendly home immediately;
    // the schema-mutation API in #281b will later split the
    // properties JSONB into typed columns per question.
    //
    // Only on first-write so an offline re-drain doesn't duplicate
    // the layer row. Failures are non-fatal: form_submission is
    // the durable source of truth; a missed mirror just means the
    // layer is out of date until a backfill pass.
    void this.mirrorWithRetry({
      form,
      clientId: dto.clientId,
      submissionId: result.id,
      schemaVersion: dto.schemaVersion,
      response,
      submittedBy: user.id,
      capturedAt: captured,
      user,
    });
    return { id: result.id, created: true };
  }

  /**
   * Insert a row into the form's paired data_layer (#281e). The
   * form's `data.linkedLayerId` (set at create time by #283) points
   * at the layer; `data.linkedLayerKey` names the sublayer to
   * write into. If either is absent, this is a no-op: the form
   * pre-dates the auto-paired-layer feature, or the linkage has
   * been deliberately removed.
   *
   * V1 wire shape: globalId = the form_submission row id (so the
   * layer row and the JSONB row can be joined later); properties =
   * { ...response, _submitted_at, _submitted_by, _client_id,
   * _schema_version }. The leading-underscore keys mirror the
   * v3 feature-tracking convention (#39 / #118) and stay distinct
   * from any user-defined question name.
   */
  /**
   * The submission row is already durable. Retry the paired-layer
   * mirror a few times here. insertFeatures is idempotent on
   * globalId = submission id, so a retry cannot duplicate the feature.
   * A later leader pass picks up anything that still failed.
   * Returns false when every attempt failed. It never throws.
   */
  /** Keys of the attachments in `response` that `userId` was issued. */
  private async grantedAttachmentKeys(
    userId: string,
    response: Record<string, unknown>,
  ): Promise<string[]> {
    const keys = [...new Set(extractAttachments(response).map((a) => a.key))];
    if (keys.length === 0) return [];
    const rows = await this.prisma.storageUploadGrant.findMany({
      where: { userId, key: { in: keys } },
      select: { key: true },
    });
    return [...new Set(rows.map((r) => r.key))];
  }

  /**
   * Record that the parent row and every repeat entry row are in the
   * layer. Best effort: if this write is lost, the repair pass checks
   * the submission again, which only writes what is missing.
   */
  private async markMirrored(submissionId: string): Promise<void> {
    try {
      await this.prisma.formSubmission.updateMany({
        where: { id: submissionId, mirroredAt: null },
        data: { mirroredAt: new Date() },
      });
    } catch (err) {
      this.log.warn(
        `could not record the mirror of submission ${submissionId}: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  private async mirrorWithRetry(
    args: Parameters<FormsService['mirrorToPairedLayer']>[0] & {
      /** The parent row is already in the layer; write only the
       *  repeat entry rows that are missing. */
      childrenOnly?: boolean;
    },
  ): Promise<boolean> {
    let last: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        if (args.childrenOnly) await this.mirrorChildrenOnly(args);
        else await this.mirrorToPairedLayer(args);
        await this.markMirrored(args.submissionId);
        return true;
      } catch (err) {
        last = err;
      }
    }
    this.log.warn(
      `mirrorToPairedLayer failed for submission ${args.submissionId}: ${
        last instanceof Error ? last.message : last
      }`,
    );
    return false;
  }

  /**
   * Leader-only repair. Finds submissions whose mirror has not been
   * recorded as finished (mirrored_at is null) and mirrors them again:
   * in full when the layer has no live row for the submission, and only
   * the missing repeat entry rows when it has.
   * Followers return without writing. Missing leader (unit tests)
   * also returns, so a test process does not scan the database.
   * Called once a minute by the timer started in onApplicationBootstrap.
   *
   * Only recent submissions on live forms and live layers are
   * considered. A submission that fails here backs off (5 minutes,
   * doubling to 6 hours), so a few that can never mirror do not hold
   * the batch and starve newer ones.
   */
  async reconcileFormMirrors(now: number = Date.now()): Promise<number> {
    if (!this.leader?.shouldRun()) return 0;
    // Leave out rows still backing off inside the query, before the
    // LIMIT. Filtering them afterwards let 200 old rows that can never
    // mirror fill every scan and hide newer misses on other forms.
    const waiting = [...this.repairBackoff]
      .filter(([, b]) => b.nextAt > now)
      .map(([id]) => id);
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; parent_last_kind?: string | null }>
    >`
      SELECT s.id,
        (
          SELECT o.kind
          FROM observation o
          WHERE o.entity = s.id
            AND o.scope = 'data_layer:' || (f.data_json->>'linkedLayerId')
              || ':' || COALESCE(f.data_json->>'linkedLayerKey', 'submissions')
          ORDER BY o.tx_time DESC
          LIMIT 1
        ) AS parent_last_kind
      FROM form_submission s
      JOIN item f ON f.id = s.form_id AND f.deleted_at IS NULL
      JOIN item l ON l.id::text = f.data_json->>'linkedLayerId'
        AND l.org_id = f.org_id
        AND l.deleted_at IS NULL
      WHERE jsonb_typeof(f.data_json->'linkedLayerId') = 'string'
        AND s.created_at > now() - make_interval(days => ${MIRROR_REPAIR_WINDOW_DAYS})
        AND NOT (s.id = ANY(${waiting}::uuid[]))
        AND s.mirrored_at IS NULL
      ORDER BY s.created_at
      LIMIT ${MIRROR_REPAIR_SCAN}
    `;
    // Scope text must stay equal to dataLayerScope(layerId, layerKey).
    if (dataLayerScope('a', 'b') !== 'data_layer:a:b') {
      throw new Error('form mirror scope drifted from dataLayerScope');
    }
    const pending = new Set(rows.map((r) => r.id));
    const stillWaiting = new Set(waiting);
    for (const id of [...this.repairBackoff.keys()]) {
      // Mirrored by someone else, aged out of the window, or trashed.
      // Rows left out of the scan because they are waiting stay.
      if (!pending.has(id) && !stillWaiting.has(id)) this.repairBackoff.delete(id);
    }
    const due = rows
      .filter((r) => (this.repairBackoff.get(r.id)?.nextAt ?? 0) <= now)
      .slice(0, MIRROR_REPAIR_BATCH);
    let repaired = 0;
    for (const row of due) {
      const submission = await this.prisma.formSubmission.findFirst({
        where: { id: row.id },
      });
      if (!submission) continue;
      const form = await this.prisma.item.findFirst({
        where: { id: submission.formId },
      });
      if (!form) continue;
      const user = {
        id: submission.submittedBy ?? 'system',
        orgId: submission.orgId,
        orgSlug: '',
        username: 'mirror-repair',
        email: '',
        orgRole: 'admin' as const,
        groupIds: [],
        capabilities: new Set<string>(),
      } as AuthUser;
      // What the layer last recorded for the parent row. Someone may
      // have deleted a row on purpose, so the repair never brings one
      // back: a deleted parent gets nothing, and below a live parent
      // only entry rows that never existed are written.
      const parentKind = row.parent_last_kind ?? null;
      if (parentKind === 'delete') {
        await this.markMirrored(submission.id);
        this.repairBackoff.delete(submission.id);
        continue;
      }
      const ok = await this.mirrorWithRetry({
        // The parent row is already there (a submission the mirror
        // finished only in part, or one from before mirrored_at):
        // write only the repeat entry rows that never existed.
        childrenOnly: parentKind !== null,
        form,
        clientId: submission.clientId,
        submissionId: submission.id,
        schemaVersion: submission.schemaVersion,
        response: submission.response as Record<string, unknown>,
        submittedBy: user.id,
        capturedAt: submission.capturedAt,
        user,
        fromStoredSubmission: true,
        verifiedAttachmentKeys: submission.verifiedAttachmentKeys ?? [],
      });
      if (ok) {
        this.repairBackoff.delete(submission.id);
        repaired += 1;
        continue;
      }
      const failures = (this.repairBackoff.get(submission.id)?.failures ?? 0) + 1;
      const delay = Math.min(
        MIRROR_REPAIR_BACKOFF_MS * 2 ** (failures - 1),
        MIRROR_REPAIR_BACKOFF_MAX_MS,
      );
      this.repairBackoff.set(submission.id, { failures, nextAt: now + delay });
      this.log.warn(
        `form mirror repair failed for ${submission.id} ` +
          `(attempt ${failures}, next in ${Math.round(delay / 60_000)} min)`,
      );
    }
    return repaired;
  }

  /**
   * Operator command (`forms:repair-rows`). Finds submissions whose
   * repeat entry rows are missing from the paired layer, however old,
   * and with `apply` writes them. Same rule as the repair pass: nothing
   * is written under a main row that was deleted, and only entry rows
   * with no history in the layer are written, so a row deleted on
   * purpose stays deleted. Without `apply` it writes nothing and counts.
   */
  async repairRepeatRows(opts: {
    apply: boolean;
    /** The organization to repair; nothing outside it is read or written. */
    orgId: string;
    formId?: string;
    days?: number;
    max?: number;
    /** Continue after this position (the `next` of an earlier run). */
    after?: string;
    log?: (message: string) => void;
  }): Promise<{
    organization: { id: string; name: string };
    submissionsChecked: number;
    submissionsMissingRows: number;
    rowsMissing: number;
    rowsWritten: number;
    parentDeleted: number;
    /** No main row in the layer at all. Needs a full mirror, not this command. */
    parentNeverWritten: number;
    failed: number;
    /** Pass as `after` to continue; null when this run reached the end. */
    next: string | null;
  }> {
    const organization = await this.prisma.organization.findFirst({
      where: { id: opts.orgId },
      select: { id: true, name: true },
    });
    if (!organization) throw new Error(`No organization ${opts.orgId}.`);
    opts.log?.(`Organization: ${organization.name} (${organization.id})`);
    if (opts.formId) {
      const owned = await this.prisma.item.findFirst({
        where: { id: opts.formId, orgId: opts.orgId, type: 'form', deletedAt: null },
        select: { id: true },
      });
      if (!owned) throw new Error(`Form ${opts.formId} is not a form of ${organization.name}.`);
    }
    let afterAt: string | null = null;
    let afterId: string | null = null;
    if (opts.after !== undefined) {
      const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)_([0-9a-f-]{36})$/i.exec(opts.after);
      if (!m) throw new Error('--after is not a position printed by an earlier run.');
      afterAt = m[1]!;
      afterId = m[2]!;
    }
    const days = opts.days ?? 365;
    const max = Math.max(1, Math.min(opts.max ?? 1000, 100_000));
    const out = {
      organization: { id: organization.id, name: organization.name },
      submissionsChecked: 0,
      submissionsMissingRows: 0,
      rowsMissing: 0,
      rowsWritten: 0,
      parentDeleted: 0,
      parentNeverWritten: 0,
      failed: 0,
      next: null as string | null,
    };
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; parent_last_kind: string | null; position: string }>
    >`
      SELECT s.id,
        to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position,
        (
          SELECT o.kind
          FROM observation o
          WHERE o.entity = s.id
            AND o.scope = 'data_layer:' || (f.data_json->>'linkedLayerId')
              || ':' || COALESCE(f.data_json->>'linkedLayerKey', 'submissions')
          ORDER BY o.tx_time DESC
          LIMIT 1
        ) AS parent_last_kind
      FROM form_submission s
      JOIN item f ON f.id = s.form_id AND f.deleted_at IS NULL AND f.org_id = ${opts.orgId}::uuid
      JOIN item l ON l.id::text = f.data_json->>'linkedLayerId'
        AND l.org_id = f.org_id
        AND l.deleted_at IS NULL
      WHERE jsonb_typeof(f.data_json->'linkedLayerId') = 'string'
        AND s.org_id = ${opts.orgId}::uuid
        AND s.created_at > now() - make_interval(days => ${days})
        AND s.mirrored_at IS NULL
        AND (${opts.formId ?? null}::uuid IS NULL OR s.form_id = ${opts.formId ?? null}::uuid)
        AND (${afterAt}::timestamptz IS NULL OR (s.created_at, s.id) > (${afterAt}::timestamptz, ${afterId}::uuid))
      ORDER BY s.created_at, s.id
      LIMIT ${max}
    `;
    if (rows.length === max) out.next = `${rows[rows.length - 1]!.position}_${rows[rows.length - 1]!.id}`;
    for (const row of rows) {
      out.submissionsChecked += 1;
      if (row.parent_last_kind === null) {
        out.parentNeverWritten += 1;
        continue;
      }
      const submission = await this.prisma.formSubmission.findFirst({ where: { id: row.id } });
      if (!submission) continue;
      if (row.parent_last_kind === 'delete') {
        out.parentDeleted += 1;
        if (opts.apply) await this.markMirrored(submission.id);
        continue;
      }
      const form = await this.prisma.item.findFirst({ where: { id: submission.formId } });
      if (!form) continue;
      const user = {
        id: submission.submittedBy ?? 'system',
        orgId: submission.orgId,
        orgSlug: '',
        username: 'mirror-repair',
        email: '',
        orgRole: 'admin' as const,
        groupIds: [],
        capabilities: new Set<string>(),
      } as AuthUser;
      const args = {
        form,
        clientId: submission.clientId,
        submissionId: submission.id,
        schemaVersion: submission.schemaVersion,
        response: submission.response as Record<string, unknown>,
        submittedBy: user.id,
        capturedAt: submission.capturedAt,
        user,
        fromStoredSubmission: true,
        verifiedAttachmentKeys: submission.verifiedAttachmentKeys ?? [],
      };
      try {
        const report = { missing: 0 };
        await this.mirrorChildrenOnly(args, report);
        if (report.missing > 0) out.submissionsMissingRows += 1;
        out.rowsMissing += report.missing;
        if (opts.apply) {
          if (report.missing > 0) {
            if (!(await this.mirrorWithRetry({ ...args, childrenOnly: true }))) {
              out.failed += 1;
              opts.log?.(`submission ${submission.id}: could not write the missing rows`);
              continue;
            }
            out.rowsWritten += report.missing;
          } else {
            await this.markMirrored(submission.id);
          }
        }
      } catch (err) {
        out.failed += 1;
        opts.log?.(
          `submission ${submission.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return out;
  }

  private async mirrorToPairedLayer(args: {
    form: Pick<Item, 'id' | 'orgId' | 'ownerId' | 'data'>;
    clientId: string;
    submissionId: string;
    schemaVersion: number;
    response: Record<string, unknown>;
    submittedBy: string;
    capturedAt: Date;
    user: AuthUser;
    /** The response comes from a stored form_submission row (the
     *  leader's repair pass), not from the request being served. */
    fromStoredSubmission?: boolean;
    /** With fromStoredSubmission: the keys checked against the
     *  submitter's upload grants when the submission was stored. */
    verifiedAttachmentKeys?: readonly string[];
  }): Promise<void> {
    const data = args.form.data as
      | { linkedLayerId?: unknown; linkedLayerKey?: unknown }
      | null;
    const layerId =
      data && typeof data.linkedLayerId === 'string'
        ? data.linkedLayerId
        : null;
    const layerKey =
      data && typeof data.linkedLayerKey === 'string'
        ? data.linkedLayerKey
        : 'submissions';
    if (!layerId) return;
    await this.assertMirrorTarget(args.form, layerId);

    // Pull every attachment descriptor (#292) recursively so we can
    // register them in the standard v3 feature_attachment table
    // alongside the parent feature. Each descriptor is shaped
    // { name, mimeType, sizeBytes, url, key } per the form runtime's
    // direct-to-MinIO upload path (#280).
    //
    // #353: we used to ALSO strip these descriptors out of properties
    // JSONB so the parent row carried no attachment payload. That
    // turned out to break the Form View's inline rendering: without
    // the descriptors in JSONB, the panel had no way to show "the
    // photo for THIS instance" next to a repeat-group's photo
    // question. Now we keep the descriptors in properties so the
    // Form View can render thumbnails inline at their captured
    // location, AND register them in feature_attachment so the
    // standard v3 attachments UI (the Attachments column in every
    // attribute table, #352) keeps working. Storage cost is small
    // (~300 bytes per descriptor) and the duplication keeps both
    // surfaces honest.
    // Photos and files kept from removed questions are not registered
    // on the layer: the layer's readers would see them while the text
    // of the same answer is for the owner and admins only. The files
    // stay in storage, referenced by the stored response.
    const { [RETAINED_KEY]: _kept, [REVIEW_KEY]: _review, ...answersOnly } = args.response;
    void _kept;
    void _review;
    const attachments = extractAttachments(answersOnly);

    const properties: Record<string, unknown> = {
      ...args.response,
      // System bookkeeping carried in two parallel naming
      // conventions (#329):
      //
      //   - The underscore-prefixed names (_submitted_at etc.)
      //     follow the v3 feature-tracking convention (#39 / #118)
      //     and stay distinct from any user-defined question id.
      //     Internal feature-tracking UIs read these.
      //
      //   - The non-prefixed names match the typed columns that
      //     createPairedDataLayerForForm provisions on the paired
      //     layer (submitted_at, submitted_by, schema_version).
      //     data-layer features's #294 property-spread populates typed
      //     columns by matching property keys to column names; the
      //     names have to be identical for that to fire. Without
      //     this duplication, every submitted row showed the three
      //     bookkeeping columns as NULL even though the data was
      //     present in JSONB.
      //
      // Write order: user response first, system bookkeeping last,
      // so a malformed form with a question named `submitted_at`
      // can't shadow the timestamp. The form designer should
      // eventually reject those reserved ids; for now, last-write-
      // wins is the safe default.
      _submission_id: args.submissionId,
      _client_id: args.clientId,
      _schema_version: args.schemaVersion,
      _submitted_at: args.capturedAt.toISOString(),
      _submitted_by: args.submittedBy,
      submitted_at: args.capturedAt.toISOString(),
      submitted_by: args.submittedBy,
      schema_version: args.schemaVersion,
    };
    // Answers kept from removed questions live in the stored response
    // only; they are not columns of the layer.
    delete properties[RETAINED_KEY];
    delete properties[REVIEW_KEY];

    // #323: extract the geometry value from the response when the
    // form has a geo-question binding. The paired-layer-upgrade
    // path in items.service.ts already promoted the layer's
    // geometryType when the form was last saved; we look up the
    // current geometryType off the layer here so we know whether to
    // pass isTable (no geom column) or pack a real GeoJSON geometry.
    const layerRow = await this.prisma.item.findFirst({
      where: { id: layerId },
      select: { data: true },
    });
    const sublayerGeomType = readSublayerGeometryType(
      layerRow?.data,
      layerKey,
    );
    const isTable = sublayerGeomType === null;
    let geometry: unknown = undefined;
    if (!isTable) {
      const binding = pickFormGeometryBinding(args.form.data);
      if (binding) {
        geometry = responseValueToGeoJson(
          (args.response as Record<string, unknown>)[binding.questionId],
          binding.geometryType,
        );
      }
    }

    await this.dataLayerFeatures.insertFeatures(
      layerId,
      layerKey,
      [
        {
          globalId: args.submissionId,
          properties,
          ...(geometry !== undefined ? { geometry } : {}),
        },
      ],
      args.user,
      // Table sublayer (geometryType=null) skips the geom column
      // entirely (#192). Geo sublayers go through the spatial
      // INSERT branch and pick up the geom from feature.geometry.
      { isTable, roundComputed: calculatedQuestionIds(args.form.data) },
    );

    // #326: write per-instance child rows for each top-level repeat
    // group into its related sublayer. The designer materialized
    // those sublayers on save (syncPairedLayerColumns) with a
    // parent_submission_id field that we populate here from the
    // parent's _global_id. Properties JSONB on the parent row STILL
    // carries the full nested response (so the Form View's
    // properties-driven render keeps working without a join); this
    // is a parallel projection useful for queries / exports.
    //
    // Errors are non-fatal per the same rationale as attachments:
    // the parent row + JSONB are authoritative; a child-row write
    // failure shouldn't 500 the submission.
    let childFailure: unknown;
    try {
      await this.mirrorRepeatGroupsToChildSublayers({
        formData: args.form.data,
        layerId,
        parentLayerKey: layerKey,
        // #353: pass the full response (with attachment descriptors)
        // so per-instance child rows on the related sublayer get the
        // same inline-photo treatment the parent row does. The
        // Form View's inline render walks the response at any depth.
        response: args.response,
        parentGlobalId: args.submissionId,
        clientId: args.clientId,
        schemaVersion: args.schemaVersion,
        capturedAt: args.capturedAt,
        submittedBy: args.submittedBy,
        user: args.user,
      });
    } catch (err) {
      this.log.warn(
        `repeat-group mirror failed for submission ${args.submissionId}: ${
          err instanceof Error ? err.message : err
        }`,
      );
      // Attachments below still get registered. The failure is raised
      // after them so the retry wrapper and the repair pass see it.
      childFailure = err;
    }

    // Register each attachment in the v3 feature_attachment table
    // keyed on (layerId=submissions, featureId=submissionId). Errors
    // are logged but don't fail the submission: the JSONB form_
    // submission row is the authoritative copy and the attachment
    // file already lives in MinIO.
    //
    // #327: log attachment counts so an operator can grep
    // `attachment register` to confirm the path actually fires for
    // a given submission. Common silent-failure mode is a form whose
    // runtime didn't upload the attachment (#280) and so the
    // descriptor isn't in the response shape extractAttachments
    // recognizes; the count==0 log line surfaces that case
    // unambiguously.
    if (attachments.length > 0) {
      this.log.log(
        `submission ${args.submissionId}: registering ${attachments.length} attachment(s) on layer ${layerId}/${layerKey}`,
      );
    }
    // Attachments switched off on the target layer: do not add rows to
    // the layer's attachment table. Nothing is lost. The descriptors
    // stay in the row's properties (kept above), so the Form View
    // still shows each photo, and the files stay in storage. The
    // designer warns about this setup ahead of time.
    if (
      attachments.length > 0 &&
      !readSublayerAttachmentsEnabled(layerRow?.data, layerKey)
    ) {
      this.log.warn(
        `submission ${args.submissionId}: attachments are off on layer ${layerId}/${layerKey}; ${attachments.length} attachment(s) kept on the submission only`,
      );
      if (childFailure !== undefined) throw childFailure;
      return;
    }
    let attachmentsOk = 0;
    for (const att of attachments) {
      try {
        await this.dataLayerAttachments.register(
          layerId,
          layerKey,
          args.submissionId,
          {
            fileName: att.name,
            mime: att.mimeType,
            sizeBytes: att.sizeBytes,
            storageKey: att.key,
            storageUrl: att.url,
          },
          args.submittedBy,
          // No share scope: the mirror writes as the form, not as a
          // caller with limited access.
          undefined,
          // The repair pass can run up to MIRROR_REPAIR_WINDOW_DAYS
          // after the upload, past the presign grant's lifetime. It
          // passes as already referenced only the keys submit checked
          // against the submitter's grants. Every other key the stored
          // answers name came straight from the client and still needs
          // a live grant, so repair cannot attach someone else's file.
          args.fromStoredSubmission
            ? { storedKeys: [...(args.verifiedAttachmentKeys ?? [])] }
            : {},
        );
        attachmentsOk += 1;
      } catch (err) {
        this.log.warn(
          `attachment register failed for submission ${args.submissionId}: ${
            err instanceof Error ? err.message : err
          }`,
        );
      }
    }
    if (attachments.length > 0) {
      this.log.log(
        `submission ${args.submissionId}: ${attachmentsOk}/${attachments.length} attachment(s) registered`,
      );
    }
    if (childFailure !== undefined) throw childFailure;
  }

  /**
   * Write only the repeat entry rows of a submission whose parent row
   * is already in the layer. Entry row ids come from the submission id,
   * group and position, so rows that already exist are skipped.
   */
  private async mirrorChildrenOnly(
    args: Parameters<FormsService['mirrorToPairedLayer']>[0],
    report?: { missing: number },
  ): Promise<void> {
    const data = args.form.data as
      | { linkedLayerId?: unknown; linkedLayerKey?: unknown }
      | null;
    const layerId =
      data && typeof data.linkedLayerId === 'string' ? data.linkedLayerId : null;
    const layerKey =
      data && typeof data.linkedLayerKey === 'string'
        ? data.linkedLayerKey
        : 'submissions';
    if (!layerId) return;
    await this.assertMirrorTarget(args.form, layerId);
    await this.mirrorRepeatGroupsToChildSublayers({
      formData: args.form.data,
      layerId,
      parentLayerKey: layerKey,
      response: args.response,
      parentGlobalId: args.submissionId,
      clientId: args.clientId,
      schemaVersion: args.schemaVersion,
      capturedAt: args.capturedAt,
      submittedBy: args.submittedBy,
      user: args.user,
      onlyNeverExisted: true,
      ...(report ? { report } : {}),
    });
  }

  /**
   * Which of `ids` the layer has any observation for, a delete
   * included. A row that was deleted on purpose has one, so a repair
   * that writes only ids with none cannot bring it back.
   */
  private async idsWithHistory(
    layerId: string,
    layerKey: string,
    ids: readonly string[],
  ): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.$queryRaw<Array<{ entity: string }>>`
      SELECT DISTINCT entity::text AS entity
      FROM observation
      WHERE scope = ${dataLayerScope(layerId, layerKey)}
        AND entity = ANY(${[...ids]}::uuid[])
    `;
    return new Set(rows.map((r) => r.entity));
  }

  /**
   * Re-check the link before writing into it. The save path already
   * requires the person who set `linkedLayerId` to be able to edit
   * the layer, but the link is stored and replayed later, by the
   * submitter and by the repair pass, so the target is checked again
   * at write time: it must be a live data layer in the form's own
   * org, and owned by the form's owner or one the form's owner can
   * still edit. Throws, so the repair pass backs off instead of
   * writing.
   */
  private async assertMirrorTarget(
    form: Pick<Item, 'id' | 'orgId' | 'ownerId'>,
    layerId: string,
  ): Promise<void> {
    const layer = UUID_RE.test(layerId)
      ? await this.prisma.item.findFirst({ where: { id: layerId } })
      : null;
    if (
      !layer ||
      layer.type !== 'data_layer' ||
      layer.deletedAt !== null ||
      layer.orgId !== form.orgId
    ) {
      throw new Error(
        `form ${form.id} links to ${layerId}, which is not a live data layer in its org`,
      );
    }
    // The form's owner may always write into a layer they own. The
    // `form-paired` tag is not a reason to skip the check: tags are
    // editable by anyone with edit on the layer, so a form linked by
    // someone whose share was later revoked would keep writing.
    if (layer.ownerId === form.ownerId) return;
    const owner = await this.authSync.principalForUserId(form.ownerId);
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: layer.id },
    });
    if (!owner || !this.sharing.canEdit(owner, layer, shares)) {
      throw new Error(
        `form ${form.id} owner can no longer edit linked layer ${layerId}`,
      );
    }
  }

  /**
   * #326 -- mirror top-level repeat-group answers into per-instance
   * rows on related sublayers of the paired data_layer.
   *
   * The form designer materializes a related sublayer for every
   * repeat group with column-mapped children when the form is
   * saved (see syncPairedLayerColumns in designer.tsx). At submit
   * time this method walks the same set, iterates each group's
   * instance array on the response, and calls dataLayerFeatures.insertFeatures
   * once per instance against the matching sublayer with
   * parent_submission_id pre-stamped on the row.
   *
   * Idempotency: instance global_ids are derived deterministically
   * from `${parentGlobalId}:${groupId}:${index}` so a re-drained
   * offline submission queue reinserts the SAME global_id and the
   * v3 unique index treats the second write as a no-op (or, with
   * temporal versioning, as the latest valid_to range -- both
   * outcomes safe).
   *
   * A group bound to an existing related table (bindTo.layerKey)
   * writes into that table instead, with the table's parentFkColumn
   * set to the parent row; see repeatGroupTargetSublayer.
   *
   * Skipped groups:
   *   - groups with no target sublayer (attachment-only or no
   *     column-mapped children on a paired layer, or no binding).
   *     Their answers stay in the parent row's properties JSONB only.
   *   - groups whose response value isn't an array (the form
   *     runtime always writes an array; defensive against partial
   *     drafts).
   *   - empty arrays. No-op insert.
   *
   * Attachment-flavored children inside a repeat group still go
   * through the parent's feature_attachment registration (#292 +
   * extractAttachments), not per-instance. Future #327 follow-up
   * can re-key those by instance once the runtime tags them.
   */
  private async mirrorRepeatGroupsToChildSublayers(args: {
    formData: Prisma.JsonValue;
    layerId: string;
    /** The sublayer the parent row went into; never a child target. */
    parentLayerKey: string;
    response: Record<string, unknown>;
    parentGlobalId: string;
    clientId: string;
    schemaVersion: number;
    capturedAt: Date;
    submittedBy: string;
    user: AuthUser;
    /** Repair: write only rows with no history in the layer, so a row
     *  deleted on purpose stays deleted. */
    onlyNeverExisted?: boolean;
    /** With onlyNeverExisted: count the rows that would be written and write none. */
    report?: { missing: number };
  }): Promise<void> {
    const formData = args.formData;
    if (!formData || typeof formData !== 'object') return;
    const questions = (formData as { questions?: unknown }).questions;
    if (!Array.isArray(questions)) return;

    // Snapshot the current paired-layer schema so we can confirm a
    // related sublayer actually exists before trying to insert into
    // it. The designer materializes them on save, but a form whose
    // data is hand-edited via API could drift.
    const layerRow = await this.prisma.item.findFirst({
      where: { id: args.layerId },
      select: { data: true },
    });
    const layerData = (layerRow?.data ?? {}) as {
      layers?: Array<{ id?: unknown; key?: unknown; geometryType?: unknown }>;
    };
    const sublayerKeys = new Set<string>();
    // Column on each sublayer that holds its parent row's global id,
    // when the layer declares one (an existing related table does).
    const sublayerParentFk = new Map<string, string>();
    // #336: track each sublayer's geometryType so we can pick the
    // spatial vs. table insert branch per group. Indexed by id.
    const sublayerGeomTypes = new Map<
      string,
      'point' | 'line' | 'polygon' | null
    >();
    if (Array.isArray(layerData.layers)) {
      for (const l of layerData.layers) {
        if (!l || typeof l !== 'object') continue;
        const id = (l as { id?: unknown }).id;
        if (typeof id !== 'string') continue;
        sublayerKeys.add(id);
        const fk = (l as { parentFkColumn?: unknown }).parentFkColumn;
        if (typeof fk === 'string' && fk) sublayerParentFk.set(id, fk);
        const g = (l as { geometryType?: unknown }).geometryType;
        sublayerGeomTypes.set(
          id,
          g === 'point' || g === 'line' || g === 'polygon' ? g : null,
        );
      }
    }

    const stableInstanceUuid = (
      parentGlobalId: string,
      groupId: string,
      index: number,
    ): string => {
      // We don't need RFC-strict v5; we need stable across retries.
      // 32-hex blob from sha-1, sliced into v4-shaped 8-4-4-4-12.
      // crypto.createHash is the lightest of the always-available
      // node hashers and sha-1 is plenty for namespacing.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { createHash } = require('node:crypto') as typeof import('node:crypto');
      const h = createHash('sha1')
        .update(`${parentGlobalId}:${groupId}:${index}`)
        .digest('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
    };

    let failure: unknown;
    for (const qRaw of questions) {
      if (!qRaw || typeof qRaw !== 'object') continue;
      const q = qRaw as {
        type?: unknown;
        id?: unknown;
        repeat?: unknown;
        children?: unknown;
        bindTo?: { layerKey?: unknown };
      };
      if (q.type !== 'group' || !q.repeat) continue;
      if (typeof q.id !== 'string') continue;
      const target = repeatGroupTargetSublayer(q, sublayerKeys, args.parentLayerKey);
      if (!target) continue;
      const parentFk = sublayerParentFk.get(target);
      const instances = args.response[q.id];
      if (!Array.isArray(instances) || instances.length === 0) continue;

      // #336: per-instance geometry. If the related sublayer was
      // promoted to spatial by the designer (a child geo question
      // was present at save time), pluck the matching value out of
      // each instance and pack it as GeoJSON; otherwise this stays
      // undefined and data-layer features rides the table insert branch.
      const subGeomType = sublayerGeomTypes.get(target) ?? null;
      const isTable = subGeomType === null;
      const childGeoBinding =
        !isTable && Array.isArray(q.children)
          ? pickGeoBindingInQuestions(q.children)
          : null;

      const inserts: Array<{
        globalId: string;
        properties: Record<string, unknown>;
        geometry?: unknown;
      }> = [];
      for (let i = 0; i < instances.length; i += 1) {
        const inst = instances[i];
        if (!inst || typeof inst !== 'object') continue;
        const instObj = inst as Record<string, unknown>;
        // Each child row carries the same bookkeeping the parent
        // does (so the attribute table renders Submitted at /
        // Submitted by per row), plus the FK to the parent. The
        // bookkeeping fields appear in BOTH naming conventions
        // for the same #329 reason as the parent path.
        const properties: Record<string, unknown> = {
          ...instObj,
          parent_submission_id: args.parentGlobalId,
          _parent_submission_id: args.parentGlobalId,
          _submission_id: args.parentGlobalId,
          _client_id: args.clientId,
          _schema_version: args.schemaVersion,
          _submitted_at: args.capturedAt.toISOString(),
          _submitted_by: args.submittedBy,
          submitted_at: args.capturedAt.toISOString(),
          submitted_by: args.submittedBy,
          schema_version: args.schemaVersion,
          // An existing related table links rows to their parent
          // through its own column; fill it so the rows show up
          // under the submission's feature.
          ...(parentFk ? { [parentFk]: args.parentGlobalId } : {}),
        };
        const row: {
          globalId: string;
          properties: Record<string, unknown>;
          geometry?: unknown;
        } = {
          globalId: stableInstanceUuid(args.parentGlobalId, q.id, i),
          properties,
        };
        // Per-instance geometry (#336). Same shape contract as the
        // parent path: { lat, lng } -> Point, a path -> LineString and an
        // area -> Polygon (responseValueToGeoJson). Anything malformed
        // arrives as undefined and the row inserts without a geom
        // (partial rows are better than dropped rows).
        if (childGeoBinding) {
          const geometry = responseValueToGeoJson(
            instObj[childGeoBinding.questionId],
            childGeoBinding.geometryType,
          );
          if (geometry !== undefined) row.geometry = geometry;
        }
        inserts.push(row);
      }

      let toWrite = inserts;
      if (args.onlyNeverExisted && inserts.length > 0) {
        try {
          const known = await this.idsWithHistory(
            args.layerId,
            target,
            inserts.map((r) => r.globalId),
          );
          toWrite = inserts.filter((r) => !known.has(r.globalId));
        } catch (err) {
          failure ??= err;
          continue;
        }
      }
      if (toWrite.length === 0) continue;
      if (args.report) {
        args.report.missing += toWrite.length;
        continue;
      }

      try {
        await this.dataLayerFeatures.insertFeatures(
          args.layerId,
          target,
          toWrite,
          args.user,
          { isTable },
        );
      } catch (err) {
        this.log.warn(
          `repeat-group child-row insert failed (group=${q.id}, sublayer=${target}, count=${toWrite.length}): ${
            err instanceof Error ? err.message : err
          }`,
        );
        // The other groups still get their turn; the failure is
        // raised at the end so the caller does not record the mirror
        // as finished and the repair pass writes the missing rows.
        failure ??= err;
      }
    }
    if (failure !== undefined) throw failure;
  }

  /**
   * Helper for the form_submission_received notification (#229, #190).
   *
   * Resolves the submitter's display name, builds a rendered receipt
   * (every answered question on the form, in presentation order) from
   * the form schema + response, and fans out the email to:
   *
   *   - The form owner, when `notify.notifyOwner` is unset or true
   *     (default).
   *   - Every address in `notify.extraRecipients` (#190 Phase 1).
   *
   * Owner fan-out goes through `notify()` so per-user preferences
   * still apply (the owner can mute the type from their settings).
   * Extra recipients go through `notifyAddress()` which bypasses
   * preferences -- they're addresses chosen by the form author, not
   * users with their own opt-in.
   *
   * Errors are swallowed: a queued notification failing must never
   * roll back the submission the user just made.
   */
  private async notifyFormSubmissionReceived(args: {
    formId: string;
    formTitle: string;
    formOwnerId: string;
    formData: Prisma.JsonValue;
    submissionId: string;
    submitter: AuthUser;
    response: Record<string, unknown>;
  }): Promise<void> {
    try {
      const submitterRow = await this.prisma.user.findFirst({
        where: { id: args.submitter.id },
        select: { fullName: true, username: true },
      });
      const submittedByName =
        submitterRow?.fullName || submitterRow?.username || 'Someone';
      const summary = pickResponseSummary(args.response);
      const answers = renderAnswers(args.formData, args.response);
      const payload: Prisma.InputJsonValue = {
        formItemId: args.formId,
        formTitle: args.formTitle,
        submissionId: args.submissionId,
        submittedByName,
        summary,
        answers,
      };

      // notify.notifyOwner defaults to true. Read it off the form's
      // data JSON (the FormSchema). Any non-object data shape (legacy
      // forms, malformed) falls back to the default behavior.
      const notifyCfg =
        args.formData &&
        typeof args.formData === 'object' &&
        !Array.isArray(args.formData)
          ? ((args.formData as { notify?: unknown }).notify as
              | { notifyOwner?: unknown; extraRecipients?: unknown }
              | undefined)
          : undefined;
      const notifyOwner = notifyCfg?.notifyOwner !== false;
      const extras = formExtraRecipients(
        notifyCfg?.extraRecipients,
        isPlainEmailAddress,
      );

      // Resolve the owner's email up front so we can de-dup against
      // extras: an author who lists themselves in extraRecipients
      // shouldn't get two copies. Lower-case for case-insensitive
      // compare; the worker still sends to the canonical-cased address
      // we capture on the row.
      const ownerRow = notifyOwner
        ? await this.prisma.user.findFirst({
            where: { id: args.formOwnerId },
            select: { email: true },
          })
        : null;
      const ownerEmailLower = (ownerRow?.email ?? '').toLowerCase();

      if (notifyOwner) {
        await this.notifications.notify(
          args.formOwnerId,
          'form_submission_received',
          payload,
        );
      }
      for (const addr of extras) {
        if (ownerEmailLower && addr.toLowerCase() === ownerEmailLower) {
          continue;
        }
        await this.notifications.notifyAddress(
          args.formOwnerId,
          'form_submission_received',
          payload,
          addr,
        );
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `form_submission_received notify failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  async list(
    formId: string,
    user: AuthUser,
    opts: { limit?: number; before?: string } = {},
  ): Promise<
    Array<{
      id: string;
      clientId: string;
      response: unknown;
      submittedBy: string | null;
      capturedAt: string;
      createdAt: string;
      schemaVersion: number;
    }>
  > {
    const form = await this.getVisibleForm(formId, user);
    if (form.ownerId !== user.id && user.orgRole !== 'admin') {
      throw new ForbiddenException(
        'Only the form owner or an org admin can view submissions.',
      );
    }
    // Page with a cursor on the last id seen. The cursor row must be a
    // submission of this form; ordering adds id so ties on createdAt
    // still give every row exactly once.
    if (opts.before !== undefined) {
      const cursorRow = await this.prisma.formSubmission.findFirst({
        where: { id: opts.before, formId: form.id, orgId: form.orgId },
        select: { id: true },
      });
      if (!cursorRow) {
        throw new BadRequestException('before must be the id of a submission of this form.');
      }
    }
    const rows = await this.prisma.formSubmission.findMany({
      where: { formId: form.id, orgId: form.orgId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: Math.max(1, Math.min(opts.limit ?? 100, 500)),
      ...(opts.before !== undefined ? { cursor: { id: opts.before }, skip: 1 } : {}),
      select: {
        id: true,
        clientId: true,
        response: true,
        submittedBy: true,
        capturedAt: true,
        createdAt: true,
        schemaVersion: true,
      },
    });
    return rows.map((r) => ({
      id: r.id,
      clientId: r.clientId,
      response: r.response,
      submittedBy: r.submittedBy,
      capturedAt: r.capturedAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      schemaVersion: r.schemaVersion,
    }));
  }

  /**
   * One-page-or-more text receipt. Same owner-or-admin gate as
   * listing submissions. The bytes are a hand-written PDF, not a
   * map print.
   */
  async submissionPdf(
    formId: string,
    submissionId: string,
    user: AuthUser,
  ): Promise<{ filename: string; bytes: Buffer }> {
    const form = await this.getVisibleForm(formId, user);
    if (form.ownerId !== user.id && user.orgRole !== 'admin') {
      throw new ForbiddenException(
        'Only the form owner or an org admin can download submissions.',
      );
    }
    const row = await this.prisma.formSubmission.findFirst({
      where: { id: submissionId, formId: form.id },
      select: {
        id: true,
        response: true,
        capturedAt: true,
      },
    });
    if (!row) throw new NotFoundException('Submission not found.');
    const schema = readFormSchema(form.data);
    const receipt = formatSubmissionReceipt({
      title: form.title,
      capturedAt: row.capturedAt.toISOString(),
      submissionId: row.id,
      questions: schema?.questions ?? [],
      response: row.response,
    });
    return {
      filename: receiptFilename(form.title, row.id),
      bytes: await this.renderReceipt(receipt),
    };
  }

  /** The PDF, or a 422 that names the characters it could not draw faithfully. */
  private async renderReceipt(receipt: SubmissionReceipt): Promise<Buffer> {
    try {
      return await renderSubmissionPdf(receipt);
    } catch (err) {
      if (err instanceof ReceiptTextUnsupportedError) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          code: 'receipt_text_unsupported',
          characters: err.characters,
          message:
            'This receipt cannot show some characters in the answers. ' +
            'The answers are saved unchanged; read them on the Responses page.',
        });
      }
      throw err;
    }
  }

  /**
   * A file kept from a removed question, for the form owner or an org
   * admin. It is served only when the stored response lists it among
   * the kept answers AND the server recorded it, when the response was
   * stored, as a file the submitter was issued an upload for
   * (verifiedAttachmentKeys); the key a client sent is never enough.
   * The caller streams it from the form's own organization, so a key
   * that belongs to another organization is refused there.
   */
  async keptFile(
    formId: string,
    submissionId: string,
    key: string,
    user: AuthUser,
  ): Promise<{ storageKey: string; fileName: string; mime: string; orgId: string }> {
    const form = await this.getVisibleForm(formId, user);
    if (form.ownerId !== user.id && user.orgRole !== 'admin') {
      throw new ForbiddenException(
        'Only the form owner or an org admin can open kept files.',
      );
    }
    const sub = await this.prisma.formSubmission.findFirst({
      where: { id: submissionId, formId: form.id, orgId: form.orgId },
      select: { response: true, verifiedAttachmentKeys: true },
    });
    const kept =
      sub?.response && typeof sub.response === 'object' && !Array.isArray(sub.response)
        ? (sub.response as Record<string, unknown>)[RETAINED_KEY]
        : undefined;
    const removed =
      kept && typeof kept === 'object' ? (kept as { removed?: unknown }).removed : undefined;
    const descriptor =
      removed && typeof removed === 'object'
        ? extractAttachments(removed as Record<string, unknown>).find((a) => a.key === key)
        : undefined;
    if (
      !sub ||
      !descriptor ||
      !(sub.verifiedAttachmentKeys ?? []).includes(key) ||
      !isKeyOfKind(key, 'feature-attachment') ||
      !keyMayBelongToOrg(key, form.orgId)
    ) {
      throw new NotFoundException('File not found');
    }
    return {
      storageKey: key,
      fileName: descriptor.name,
      mime: descriptor.mimeType,
      orgId: form.orgId,
    };
  }

  async count(formId: string, user: AuthUser): Promise<number> {
    const form = await this.getVisibleForm(formId, user);
    if (form.ownerId !== user.id && user.orgRole !== 'admin') {
      throw new ForbiddenException(
        'Only the form owner or an org admin can view submission counts.',
      );
    }
    return this.prisma.formSubmission.count({ where: { formId: form.id, orgId: form.orgId } });
  }
}

/**
 * Read the FormSchema off the form item's data JSON, or null when
 * the stored shape is not a usable schema. A form item's data IS
 * its FormSchema (the respond page and designer share this
 * contract, keying on the `questions` array); we additionally
 * require a numeric schemaVersion because the submit path compares
 * it against the client's captured version. No coercion, no
 * defaulting: a form whose data cannot be read as a schema cannot
 * be rendered by the runtime either, so refusing its submissions
 * is the consistent posture.
 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The sublayer a top-level repeat group's rows go into, or null when
 * it has none (its answers then stay on the parent row only).
 *
 * A group bound to a related table (`bindTo.layerKey`, which "Start
 * from a data layer" sets) writes into that table: the form is linked
 * to someone's existing layer, and the designer does not create new
 * sublayers there. Otherwise the group writes into the sublayer named
 * after its id, which the designer creates on the form's own paired
 * layer. The parent sublayer is never a target. The designer refuses
 * to save a form linked to an existing layer with a repeat group that
 * resolves to nothing here (unboundRepeatGroups in portal-web).
 */
export function repeatGroupTargetSublayer(
  q: { id?: unknown; bindTo?: { layerKey?: unknown } },
  sublayerKeys: ReadonlySet<string>,
  parentLayerKey: string,
): string | null {
  const bound = q.bindTo?.layerKey;
  if (typeof bound === 'string' && bound !== parentLayerKey && sublayerKeys.has(bound)) {
    return bound;
  }
  if (typeof q.id === 'string' && q.id !== parentLayerKey && sublayerKeys.has(q.id)) {
    return q.id;
  }
  return null;
}

function readFormSchema(data: Prisma.JsonValue): FormSchema | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as { schemaVersion?: unknown; questions?: unknown };
  if (typeof d.schemaVersion !== 'number') return null;
  if (!Array.isArray(d.questions)) return null;
  return data as unknown as FormSchema;
}

/**
 * Best-effort summary string for form_submission_received emails.
 * The form response shape is `{ [questionId]: answer }` where answer
 * may be a string, number, boolean, array, or nested object (for
 * groups / repeats). We pick the first non-empty primitive we hit so
 * the subject reads "New submission: <something useful>" rather
 * than a uuid. Underscore-prefixed keys (system metadata) are
 * skipped. Falls back to a short literal when nothing's available.
 */
function pickResponseSummary(
  response: Record<string, unknown> | undefined,
): string {
  if (!response) return '(no answers)';
  for (const [k, v] of Object.entries(response)) {
    if (k.startsWith('_')) continue;
    if (v === null || v === undefined || v === '') continue;
    if (typeof v === 'object') continue;
    const s = String(v);
    return s.length > 80 ? `${s.slice(0, 77)}...` : s;
  }
  return '(no answers)';
}

/**
 * Form attachment shape produced by the form-runtime upload helper
 * (apps/portal-web/src/lib/form-attachment-upload.ts) once #280's
 * direct-to-MinIO upload completes. The same shape lives in the form
 * response for photo / audio / video / file / sketch / signature
 * questions: each question's value is an array of these descriptors.
 */
interface AttachmentDescriptor {
  name: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  key: string;
}

function isAttachmentDescriptor(v: unknown): v is AttachmentDescriptor {
  if (!v || typeof v !== 'object') return false;
  const a = v as Record<string, unknown>;
  return (
    typeof a.url === 'string' &&
    typeof a.key === 'string' &&
    typeof a.name === 'string' &&
    typeof a.mimeType === 'string' &&
    typeof a.sizeBytes === 'number'
  );
}

/**
 * Walk a form response and collect every uploaded attachment
 * descriptor. Photo / audio / video / file question values are
 * arrays of descriptors; the walk is recursive so attachments
 * inside repeating-group instances (response[groupId][i].photo)
 * also get picked up.
 *
 * Pending offline-queued attachments (objects with `dataUrl` but no
 * `url`) shouldn't reach here -- the form-runtime drain step
 * (#280) uploads them and replaces them with the uploaded shape
 * before POSTing. If one slips through anyway, isAttachmentDescriptor
 * rejects it and the value stays in properties JSONB; the form
 * still works, the attachment just doesn't register in
 * feature_attachment until a manual re-upload.
 */
function extractAttachments(
  response: Record<string, unknown>,
): AttachmentDescriptor[] {
  const out: AttachmentDescriptor[] = [];
  function walk(node: unknown): void {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (isAttachmentDescriptor(item)) {
          out.push(item);
        } else {
          walk(item);
        }
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const v of Object.values(node)) walk(v);
    }
  }
  walk(response);
  return out;
}

// ---------------------------------------------------------------------------
// #325 geometry-binding helpers for the form-mirror submit path.
//
// These read the paired data_layer's logical schema + the form's
// FormSchema and pull the geo answer out of the response so the v3
// insert can ride the spatial INSERT branch with a real GeoJSON
// geometry. Without this, a form with a geopoint question would land
// the lat/lng pair in the properties JSONB but never populate the
// geom column, leaving the row invisible to map runtimes.
// ---------------------------------------------------------------------------

/**
 * Read the geometryType for a specific sublayer off a data_layer
 * item's `data` blob. Returns 'point' / 'line' / 'polygon' for a
 * spatial sublayer, null for a non-spatial table sublayer, and null
 * when the blob doesn't look like v3 layer data (defensive default,
 * since the caller treats null as "no geom column" which is also
 * the correct fallback for a malformed schema).
 */
function readSublayerGeometryType(
  data: Prisma.JsonValue | null | undefined,
  layerKey: string,
): 'point' | 'line' | 'polygon' | null {
  if (!data || typeof data !== 'object') return null;
  const layers = (data as { layers?: unknown }).layers;
  if (!Array.isArray(layers)) return null;
  for (const l of layers) {
    if (!l || typeof l !== 'object') continue;
    const id = (l as { id?: unknown }).id;
    if (id !== layerKey) continue;
    const g = (l as { geometryType?: unknown }).geometryType;
    if (g === 'point' || g === 'line' || g === 'polygon') return g;
    return null;
  }
  return null;
}

/**
 * Whether the sublayer takes attachments. Only an explicit false
 * means off; a missing flag counts as on, like everywhere else.
 */
function readSublayerAttachmentsEnabled(
  data: Prisma.JsonValue | null | undefined,
  layerKey: string,
): boolean {
  if (!data || typeof data !== 'object') return true;
  const layers = (data as { layers?: unknown }).layers;
  if (!Array.isArray(layers)) return true;
  for (const l of layers) {
    if (!l || typeof l !== 'object') continue;
    if ((l as { id?: unknown }).id !== layerKey) continue;
    return (l as { attachmentsEnabled?: unknown }).attachmentsEnabled !== false;
  }
  return true;
}

/**
 * Walk a questions array (top-level OR a group's children) and
 * return the first geo binding. Skips repeat groups at this level
 * because those carry their own per-instance geometry on a related
 * child sublayer (#326 / #336); the caller invokes this once per
 * sublayer with the right question subtree. First-wins matches
 * Survey123 + the designer-side promotion (#333).
 */
function pickGeoBindingInQuestions(
  questions: unknown[],
):
  | { questionId: string; geometryType: 'point' | 'line' | 'polygon' }
  | null {
  for (const qRaw of questions) {
    if (!qRaw || typeof qRaw !== 'object') continue;
    const q = qRaw as {
      type?: unknown;
      id?: unknown;
      repeat?: unknown;
      children?: unknown;
    };
    if (q.type === 'group') {
      if (!q.repeat && Array.isArray(q.children)) {
        const inner = pickGeoBindingInQuestions(q.children);
        if (inner) return inner;
      }
      continue;
    }
    if (typeof q.id !== 'string') continue;
    if (q.type === 'geopoint') {
      return { questionId: q.id, geometryType: 'point' };
    }
    if (q.type === 'geotrace') {
      return { questionId: q.id, geometryType: 'line' };
    }
    if (q.type === 'geoshape') {
      return { questionId: q.id, geometryType: 'polygon' };
    }
  }
  return null;
}

/**
 * Find the form's PARENT-LAYER geometry binding. Walks the form's
 * top-level questions (and non-repeat group children) for a geo
 * question. Repeat groups are skipped because each carries its own
 * per-instance binding handled by the related-sublayer write path
 * (#336).
 */
function pickFormGeometryBinding(
  formData: Prisma.JsonValue | null | undefined,
):
  | { questionId: string; geometryType: 'point' | 'line' | 'polygon' }
  | null {
  if (!formData || typeof formData !== 'object') return null;
  const questions = (formData as { questions?: unknown }).questions;
  if (!Array.isArray(questions)) return null;
  return pickGeoBindingInQuestions(questions);
}

/**
 * Build the rendered-receipt list for a submission email (#190).
 *
 * Walks the form schema in presentation order and emits one
 * `{ label, value }` row per answered question. The walk:
 *
 *   - Skips layout-only types (note, page) -- they capture nothing.
 *   - Recurses into non-repeat groups, since their children write
 *     at the TOP LEVEL of the response (per #288). That keeps the
 *     receipt flat and matches the runtime's read/write model.
 *   - Treats repeat groups as a single row labeled with the count
 *     ("Inspections: 3 entries"); the per-instance details land in
 *     a related child layer (#246 pattern), so the email points to
 *     the count and the deep link rather than inlining nested rows.
 *   - Resolves select-one / select-many choice VALUES to their LABELS
 *     when the schema carries them inline. Pick-list-sourced choices
 *     fall back to the value (resolving them needs a DB hit; not
 *     worth it for an email line).
 *   - Renders attachment-array values as a compact count
 *     ("Photo: 2 files") rather than dumping signed URLs.
 *
 * Returns an empty array if the form schema isn't parseable; the
 * renderer falls back to `summary` in that case.
 */
function renderAnswers(
  formData: Prisma.JsonValue,
  response: Record<string, unknown> | undefined,
): Array<{ label: string; value: string }> {
  if (!response || !formData || typeof formData !== 'object' || Array.isArray(formData)) {
    return [];
  }
  const data = formData as { questions?: unknown };
  const questions = Array.isArray(data.questions) ? data.questions : null;
  if (!questions) return [];
  const out: Array<{ label: string; value: string }> = [];
  for (const q of questions) {
    walkQuestionForAnswer(q, response, out);
  }
  return out;
}

function walkQuestionForAnswer(
  q: unknown,
  response: Record<string, unknown>,
  out: Array<{ label: string; value: string }>,
): void {
  if (!q || typeof q !== 'object') return;
  const qq = q as {
    id?: unknown;
    type?: unknown;
    label?: unknown;
    repeat?: unknown;
    children?: unknown;
    choices?: unknown;
    rows?: unknown;
    columns?: unknown;
  };
  const type = typeof qq.type === 'string' ? qq.type : '';
  const id = typeof qq.id === 'string' ? qq.id : '';
  if (!id || !type) return;

  // Layout-only: nothing to render in the receipt.
  if (type === 'note' || type === 'page') return;

  if (type === 'group') {
    const children = Array.isArray(qq.children) ? qq.children : [];
    if (qq.repeat && typeof qq.repeat === 'object') {
      // Repeating group -- show count as a single row.
      const raw = response[id];
      const count = Array.isArray(raw) ? raw.length : 0;
      if (count > 0) {
        const label = labelOf(qq, id);
        out.push({
          label,
          value: count === 1 ? '1 entry' : `${count} entries`,
        });
      }
      return;
    }
    // Non-repeat group: descend; children write at top level.
    for (const child of children) walkQuestionForAnswer(child, response, out);
    return;
  }

  const raw = response[id];
  if (raw === null || raw === undefined || raw === '') return;

  const label = labelOf(qq, id);
  const formatted = formatAnswerValue(raw, type, qq.choices, qq);
  if (formatted === null) return;
  out.push({ label, value: formatted });
}

function labelOf(
  q: { id?: unknown; label?: unknown },
  fallback: string,
): string {
  const lbl = typeof q.label === 'string' && q.label.trim().length > 0
    ? q.label.trim()
    : fallback;
  // Trim runaway labels so a malicious / verbose author can't blow up
  // the email body width.
  return lbl.length > 120 ? `${lbl.slice(0, 117)}...` : lbl;
}

function formatAnswerValue(
  value: unknown,
  type: string,
  choicesRaw: unknown,
  qq: { rows?: unknown; columns?: unknown } = {},
): string | null {
  // Location, name, address, hotspot and grid answers read as words, never as raw JSON.
  if (value && typeof value === 'object') {
    const text = describeObjectAnswer(type, value, qq);
    if (text) return text;
  }

  // Map answers read as a short phrase, never as raw coordinates (an older path saved as a list of points is an array,
  // so this comes before the arrays below). The email is in English, so the phrase is English and metric.
  if (value && typeof value === 'object') {
    const phrase = mapAnswerPhrase(type, value);
    if (phrase) return phrase;
  }

  // Attachment arrays render as a compact count.
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    if (value.every((v) => isAttachmentDescriptor(v))) {
      return value.length === 1 ? '1 file' : `${value.length} files`;
    }
    // Multi-choice / ranking / multi-image-choice (#295): array of
    // primitive choice values. Resolve through inline `choices` to
    // labels when possible, comma-join.
    if (
      value.every(
        (v) =>
          v === null ||
          typeof v === 'string' ||
          typeof v === 'number' ||
          typeof v === 'boolean',
      )
    ) {
      const lookup = buildChoiceLookup(choicesRaw);
      const parts = value
        .filter((v) => v !== null && v !== '')
        .map((v) => lookup.get(String(v)) ?? String(v));
      if (parts.length === 0) return null;
      return parts.join(', ');
    }
    // Heterogeneous / nested array (matrix-multi etc.) -- fall back
    // to a JSON snippet so the receipt at least carries something.
    try {
      const json = JSON.stringify(value);
      return json.length > 200 ? `${json.slice(0, 197)}...` : json;
    } catch {
      return null;
    }
  }

  // Object value (matrix, signature object, etc.) -- compact JSON.
  if (value && typeof value === 'object') {
    try {
      const text = describeUnknownObject(value);
      if (!text) return null;
      return text.length > 200 ? `${text.slice(0, 197)}...` : text;
    } catch {
      return null;
    }
  }

  if (typeof value === 'boolean') return value ? 'Yes' : 'No';

  // select-one: resolve value to label when inline choices exist.
  if (type === 'select-one' && typeof value === 'string') {
    const lookup = buildChoiceLookup(choicesRaw);
    return lookup.get(value) ?? value;
  }

  const s = String(value);
  return s.length > 500 ? `${s.slice(0, 497)}...` : s;
}

function buildChoiceLookup(choicesRaw: unknown): Map<string, string> {
  const lookup = new Map<string, string>();
  if (!Array.isArray(choicesRaw)) return lookup;
  for (const c of choicesRaw) {
    if (!c || typeof c !== 'object') continue;
    const cc = c as { value?: unknown; label?: unknown };
    if (typeof cc.value === 'string' && typeof cc.label === 'string') {
      lookup.set(cc.value, cc.label);
    }
  }
  return lookup;
}
