// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotificationType } from '@prisma/client';

/**
 * Per-NotificationType template registry. Each entry produces the
 * subject + body the worker hands to the SMTP transport. Templates
 * are pure functions of payload + a small `RenderContext` (the org
 * label, base URL, etc) so they're trivial to unit-test and don't
 * reach into the database.
 *
 * Payload shapes documented per type below. Adding a new
 * NotificationType is a two-step change: extend the schema enum +
 * the entry in this map. The worker treats unknown types as a
 * no-op delete (the row gets marked `failed` with a clear error
 * rather than breaking the queue) so a forward-rolled deploy that
 * lacks an entry doesn't poison the worker for everyone else.
 *
 * Phase 1 ships `share_created` only; the rest of the entries land
 * with the matching trigger commit and exist here as registry
 * placeholders until then.
 */

export interface RenderContext {
  /** Org name shown in subject + footer. Defaults to "GratisGIS". */
  orgLabel: string;
  /** Public-facing base URL. Used to build deep links into the
   *  portal so the recipient can click straight into the affected
   *  item / share / page. Comes from PORTAL_BASE_URL env. */
  baseUrl: string;
}

export interface RenderedNotification {
  subject: string;
  text: string;
  html: string;
}

/**
 * Payload shape for `share_created`. Captured at trigger time in
 * items.service.ts share().
 */
export interface ShareCreatedPayload {
  itemId: string;
  itemTitle: string;
  itemType: string;
  permission: 'view' | 'download' | 'edit' | 'admin';
  /** Display name of the author who shared (e.g. "Admin User"). */
  sharedByName: string;
  /** Optional ISO expiry; rendered when present. */
  expiresAt?: string;
}

/** Payload shape for share_expiring + share_expired. The cron carries
 *  the share's identifying tuple (itemId + principalType + principalId)
 *  so the idempotency lookup can find prior notifications, plus the
 *  exact expiresAt so a re-extension of the share triggers a fresh
 *  warning. */
export interface ShareExpiryPayload {
  itemId: string;
  itemTitle: string;
  itemType: string;
  /** ISO timestamp at which (or after which) the share lapses. */
  expiresAt: string;
  /** The share's principal -- needed for idempotency and for the
   *  human "you no longer have access" framing in the email body. */
  principalType: 'user' | 'group';
  principalId: string;
}

/** Payload shape for `comment_mentioned` (map comment @username). */
export interface CommentMentionedPayload {
  itemId: string;
  itemTitle: string;
  threadId: string;
  commentId: string;
  /** Display name of the author who wrote the mention. */
  mentionedByName: string;
  /** Short plain-text excerpt of the comment body. */
  snippet: string;
}

/** Payload shape for user_auto_disable_warning + user_disabled. */
export interface UserDisablePayload {
  /** ISO timestamp at which the auto-disable will fire (warning) or
   *  fired (disabled). Used by the idempotency check + the email
   *  body. */
  autoDisableAt: string;
}

/** Payload shape for editor_feature_created. The editor's owner is
 *  the immediate recipient; a richer per-target recipient list is a
 *  Phase 2b extension. */
export interface EditorFeatureCreatedPayload {
  editorId: string;
  editorTitle: string;
  /** The data_layer the feature landed in. */
  dataLayerId: string;
  dataLayerTitle: string;
  /** Layer key inside the data_layer. */
  layerKey: string;
  /** global_id of the new feature. */
  featureId: string;
  /** Display name of the author who created the feature. */
  createdByName: string;
  /** Best-effort summary string -- the first non-empty user field's
   *  value, e.g. "Building #4127". Falls back to a truncated
   *  featureId when nothing better is available. */
  summary: string;  /** Set when one request created more than a handful of features and
   *  this single notification stands for all of them. featureId is then
   *  the first one. Absent on the normal per-feature notification. */
  featureCount?: number;
}

/** Payload shape for data_collection_feature_created. Mirrors
 *  EditorFeatureCreatedPayload but keys on the data_collection
 *  item id so the trigger path can branch + the recipient resolution
 *  can change later (e.g. notify a per-deployment list rather than
 *  the deployment owner). */
export interface DataCollectionFeatureCreatedPayload {
  dataCollectionId: string;
  dataCollectionTitle: string;
  /** The data_layer the feature landed in. */
  dataLayerId: string;
  dataLayerTitle: string;
  /** Layer key inside the data_layer. */
  layerKey: string;
  /** global_id of the new feature. */
  featureId: string;
  /** Display name of the author who created the feature. */
  createdByName: string;
  /** Best-effort summary string from the first non-empty user field. */
  summary: string;  /** Set when one request created more than a handful of features and
   *  this single notification stands for all of them. featureId is then
   *  the first one. Absent on the normal per-feature notification. */
  featureCount?: number;
}

/** Payload shape for form_submission_received. */
export interface FormSubmissionReceivedPayload {
  formItemId: string;
  formTitle: string;
  /** form_submission row id; deep-link target. */
  submissionId: string;
  /** Display name of the submitter. Falls back to "Someone" when
   *  the form is configured for anonymous responses. */
  submittedByName: string;
  /** Best-effort summary from the first answered question. */
  summary: string;
  /**
   * Rendered receipt: every answered question on the form, in
   * presentation order, as `{ label, value }` pairs (#190). Empty /
   * unanswered questions are dropped server-side so the email body
   * is just the things the responder actually filled in. The renderer
   * formats the list as an HTML table. Optional so older queued rows
   * (pre-#190) still render cleanly with just `summary`.
   */
  answers?: Array<{ label: string; value: string }>;
}

/** Payload shape for data_collection_schema_break (#230 Phase A).
 *  Fired when an admin saves a data_layer change that drops a
 *  layer or swaps its geometryType -- both break offline copies
 *  the field has already downloaded. Recipients are deployment
 *  owners of every data_collection that transitively depends on
 *  the changed data_layer. The body summarises which layers
 *  changed so the recipient knows which area to rebuild. */
export interface DataCollectionSchemaBreakPayload {
  /** The data_collection (deployment) item the recipient owns. */
  dataCollectionId: string;
  dataCollectionTitle: string;
  /** The data_layer that changed upstream. */
  dataLayerId: string;
  dataLayerTitle: string;
  /** Display name of the admin who made the change. */
  changedByName: string;
  /** Layer keys that were dropped from the data_layer schema. */
  droppedLayerKeys: string[];
  /** Layer keys whose geometryType changed (e.g. point->polygon). */
  geometryChangedLayerKeys: string[];
}

/**
 * #250: per-type variable manifest exposed to the admin template
 * editor. Each entry describes a placeholder the admin can drop into
 * subject / bodyHtml / bodyText with click-to-insert -- no need to
 * memorize {{itemTitle}} vs {{itemId}}. The shape is intentionally
 * shallow (no nested vars yet) because mustache-lite doesn't support
 * dotted paths anyway.
 */
export interface TemplateVariableDescriptor {
  /** Substitution name as it appears inside `{{...}}`. */
  name: string;
  /** Short human-friendly label for the palette button. */
  label: string;
  /** One-line description shown in the palette button's tooltip. */
  description?: string;
  /** Concrete example value the admin can preview against. Mirrors
   *  the value in SAMPLE_PAYLOADS so what they see in the palette
   *  matches what the live preview substitutes. */
  example?: string;
  /** When true, the variable holds HTML (e.g. a pre-rendered link)
   *  and should be inserted as `{{{name}}}` (raw / unescaped) rather
   *  than `{{name}}`. None of the existing renderers expose any HTML
   *  variables, but the field exists so future templates can. */
  raw?: boolean;
}

/**
 * #250: standard variables available to EVERY type. The runtime
 * always merges these in via RenderContext, so the palette should
 * always offer them too.
 */
const STANDARD_VARIABLES: TemplateVariableDescriptor[] = [
  {
    name: 'orgLabel',
    label: 'Organization name',
    description: 'Your portal\'s display name (PORTAL_NAME env).',
    example: 'GratisGIS',
  },
  {
    name: 'baseUrl',
    label: 'Portal base URL',
    description: 'Public-facing URL prefix for deep links.',
    example: 'https://demo.gratisgis.org',
  },
];

/**
 * #250: per-NotificationType variable manifest. Keys mirror the
 * NotificationType enum + the payload shapes above; values describe
 * each variable for the palette. Adding a new type? Drop an entry
 * here next to the renderer + sample payload entries -- if a type
 * is missing the palette falls back to the standard variables only.
 */
const TYPE_VARIABLES: { [K in NotificationType]?: TemplateVariableDescriptor[] } = {
  share_created: [
    { name: 'itemId', label: 'Item ID', example: '00000000-0000-4000-8000-000000000001' },
    { name: 'itemTitle', label: 'Item title', example: 'City Park Trees' },
    { name: 'itemType', label: 'Item type', example: 'data-layer' },
    {
      name: 'permission',
      label: 'Permission',
      description: 'view / download / edit / admin',
      example: 'view',
    },
    { name: 'sharedByName', label: 'Shared by', example: 'Admin User' },
    {
      name: 'expiresAt',
      label: 'Expires at',
      description: 'ISO timestamp; empty when share has no expiry.',
      example: 'in 7 days',
    },
  ],
  share_expiring: [
    { name: 'itemId', label: 'Item ID' },
    { name: 'itemTitle', label: 'Item title', example: 'City Park Trees' },
    { name: 'itemType', label: 'Item type' },
    { name: 'expiresAt', label: 'Expires at', example: 'in 3 days' },
    { name: 'principalType', label: 'Recipient type', description: 'user or group' },
    { name: 'principalId', label: 'Recipient ID' },
  ],
  share_expired: [
    { name: 'itemId', label: 'Item ID' },
    { name: 'itemTitle', label: 'Item title', example: 'City Park Trees' },
    { name: 'itemType', label: 'Item type' },
    { name: 'expiresAt', label: 'Expired at', example: 'yesterday' },
    { name: 'principalType', label: 'Recipient type' },
    { name: 'principalId', label: 'Recipient ID' },
  ],
  user_auto_disable_warning: [
    {
      name: 'autoDisableAt',
      label: 'Auto-disable date',
      example: 'in 5 days',
    },
  ],
  user_disabled: [
    { name: 'autoDisableAt', label: 'Disabled at', example: 'yesterday' },
  ],
  editor_feature_created: [
    { name: 'editorId', label: 'Editor item ID' },
    { name: 'editorTitle', label: 'Editor title', example: 'Storm Drain Inspection' },
    { name: 'dataLayerId', label: 'Data layer ID' },
    { name: 'dataLayerTitle', label: 'Data layer', example: 'Storm Drains' },
    { name: 'layerKey', label: 'Layer key', example: 'drains' },
    { name: 'featureId', label: 'Feature ID', example: 'drains/123' },
    { name: 'createdByName', label: 'Created by', example: 'Contributor User' },
    {
      name: 'featureCount',
      label: 'Feature count',
      description:
        'Set only on the single summary sent when one request adds more than 10 features.',
    },
    {
      name: 'summary',
      label: 'Summary',
      description: 'First non-empty user field on the new feature.',
      example: 'Inspection #4127 (cracked grate)',
    },
  ],
  data_collection_feature_created: [
    { name: 'dataCollectionId', label: 'Deployment ID' },
    {
      name: 'dataCollectionTitle',
      label: 'Deployment',
      example: 'Yard Inspection',
    },
    { name: 'dataLayerId', label: 'Data layer ID' },
    { name: 'dataLayerTitle', label: 'Data layer', example: 'Inspection Points' },
    { name: 'layerKey', label: 'Layer key', example: 'points' },
    { name: 'featureId', label: 'Feature ID', example: 'points/456' },
    { name: 'createdByName', label: 'Created by', example: 'Field Worker' },
    {
      name: 'featureCount',
      label: 'Feature count',
      description:
        'Set only on the single summary sent when one request adds more than 10 features.',
    },
    {
      name: 'summary',
      label: 'Summary',
      description: 'First non-empty user field on the new feature.',
      example: 'Point near pool fence',
    },
  ],
  form_submission_received: [
    { name: 'formItemId', label: 'Form item ID' },
    { name: 'formTitle', label: 'Form title', example: 'Volunteer Sign-Up' },
    { name: 'submissionId', label: 'Submission ID' },
    { name: 'submittedByName', label: 'Submitted by', example: 'Visitor' },
    {
      name: 'summary',
      label: 'Summary',
      description: 'First answered question.',
      example: 'jane@example.com',
    },
  ],
  data_collection_schema_break: [
    { name: 'dataCollectionId', label: 'Deployment ID' },
    {
      name: 'dataCollectionTitle',
      label: 'Deployment',
      example: 'Yard Inspection',
    },
    { name: 'dataLayerId', label: 'Data layer ID' },
    { name: 'dataLayerTitle', label: 'Data layer', example: 'Inspection Points' },
    { name: 'changedByName', label: 'Changed by', example: 'Admin User' },
    {
      name: 'droppedLayerKeys',
      label: 'Dropped layers',
      description: 'Comma-joined list of layer keys removed from the schema.',
      example: 'burrow_points',
    },
    {
      name: 'geometryChangedLayerKeys',
      label: 'Geometry changed',
      description: 'Comma-joined list of layer keys whose geometry type changed.',
      example: '(none)',
    },
  ],
  comment_mentioned: [
    {
      name: 'itemId',
      label: 'Item ID',
      example: '00000000-0000-4000-8000-000000000001',
    },
    { name: 'itemTitle', label: 'Map title', example: 'City Park Review' },
    { name: 'threadId', label: 'Thread ID' },
    { name: 'commentId', label: 'Comment ID' },
    {
      name: 'mentionedByName',
      label: 'Mentioned by',
      example: 'Alice Author',
    },
    {
      name: 'snippet',
      label: 'Comment snippet',
      description: 'Short plain-text excerpt of the comment.',
      example: 'Hey @bob can you check this?',
    },
  ],
  storage_threshold: [
    { name: 'threshold', label: 'Threshold reached (percent)', example: '95' },
    { name: 'usedBytes', label: 'Bytes used', example: '9500000000' },
    { name: 'limitBytes', label: 'Storage limit in bytes', example: '10000000000' },
  ],
  feed_refresh_failing: [
    { name: 'itemId', label: 'Layer item ID' },
    { name: 'itemTitle', label: 'Layer title', example: 'River gauges' },
    { name: 'failures', label: 'Failures in a row', example: '3' },
    { name: 'error', label: 'Last error', example: 'The server answered 503.' },
  ],
  assistant_connected: [
    { name: 'clientName', label: 'Assistant', example: 'Claude' },
    { name: 'connectedAt', label: 'Connected at', example: 'yesterday' },
    { name: 'scopes', label: 'Access', example: 'read' },
  ],
  sign_in_address: [
    {
      name: 'kind',
      label: 'Kind',
      description: 'sign_in_address, sign_in_address_cannot_check, sign_in_address_ok, provider_check_misconfigured or secret_expiry.',
    },
    { name: 'alias', label: 'Sign-in method' },
    { name: 'host', label: 'Sign-in address host' },
    { name: 'turnedOff', label: 'Turned off' },
  ],
  backup_failed: [
    { name: 'runId', label: 'Backup run ID' },
    {
      name: 'kind',
      label: 'Kind',
      description: 'Empty for a failed backup; offsite_failed or offsite_stale for an off-site copy.',
    },
    { name: 'days', label: 'Days since the last good off-site copy' },
    { name: 'from', label: 'Fingerprint of the replaced off-site key' },
    { name: 'to', label: 'Fingerprint of the new off-site key' },
    { name: 'name', label: 'Off-site copy set aside' },
  ],
};

/**
 * #250: return the variable manifest available to the editor for a
 * given type. Always returns at least the standard ctx variables,
 * even when the type has no per-payload entry yet, so the palette
 * is never empty.
 */
export function getTemplateVariables(
  type: NotificationType,
): TemplateVariableDescriptor[] {
  const typeVars = TYPE_VARIABLES[type] ?? [];
  return [...typeVars, ...STANDARD_VARIABLES];
}

type Renderer<T> = (payload: T, ctx: RenderContext) => RenderedNotification;

const renderers: { [K in NotificationType]?: Renderer<unknown> } = {
  share_created: ((payload: ShareCreatedPayload, ctx) => {
    const itemUrl = `${ctx.baseUrl}/items/${payload.itemId}`;
    const expiryNote = payload.expiresAt
      ? ` (access expires ${formatDate(payload.expiresAt)})`
      : '';
    const subject = `${payload.sharedByName} shared "${payload.itemTitle}" with you`;
    const text =
      `${payload.sharedByName} shared "${payload.itemTitle}" with you on ${ctx.orgLabel}.\n\n` +
      `Item type: ${humanizeType(payload.itemType)}\n` +
      `Permission: ${payload.permission}${expiryNote}\n\n` +
      `Open it: ${itemUrl}\n`;
    const html =
      `<p><strong>${escapeHtml(payload.sharedByName)}</strong> shared ` +
      `<strong>${escapeHtml(payload.itemTitle)}</strong> with you on ` +
      `${escapeHtml(ctx.orgLabel)}.</p>` +
      `<ul>` +
      `<li>Item type: ${escapeHtml(humanizeType(payload.itemType))}</li>` +
      `<li>Permission: ${escapeHtml(payload.permission)}${escapeHtml(expiryNote)}</li>` +
      `</ul>` +
      `<p><a href="${escapeAttr(itemUrl)}">Open the item</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  share_expiring: ((payload: ShareExpiryPayload, ctx) => {
    const itemUrl = `${ctx.baseUrl}/items/${payload.itemId}`;
    const when = formatDate(payload.expiresAt);
    const subject = `Your access to "${payload.itemTitle}" expires soon`;
    const text =
      `Your access to "${payload.itemTitle}" on ${ctx.orgLabel} expires on ${when}.\n\n` +
      `If you still need this item, ask the owner to extend the share.\n\n` +
      `Open it: ${itemUrl}\n`;
    const html =
      `<p>Your access to <strong>${escapeHtml(payload.itemTitle)}</strong> on ` +
      `${escapeHtml(ctx.orgLabel)} expires on <strong>${escapeHtml(when)}</strong>.</p>` +
      `<p>If you still need this item, ask the owner to extend the share.</p>` +
      `<p><a href="${escapeAttr(itemUrl)}">Open the item</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  share_expired: ((payload: ShareExpiryPayload, ctx) => {
    const when = formatDate(payload.expiresAt);
    const subject = `Your access to "${payload.itemTitle}" has expired`;
    const text =
      `Your access to "${payload.itemTitle}" on ${ctx.orgLabel} expired on ${when}.\n\n` +
      `You can no longer open or query this item. If you need access, contact the owner.\n`;
    const html =
      `<p>Your access to <strong>${escapeHtml(payload.itemTitle)}</strong> on ` +
      `${escapeHtml(ctx.orgLabel)} expired on <strong>${escapeHtml(when)}</strong>.</p>` +
      `<p>You can no longer open or query this item. If you need access, contact the owner.</p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  user_auto_disable_warning: ((payload: UserDisablePayload, ctx) => {
    const when = formatDate(payload.autoDisableAt);
    const subject = `Your account on ${ctx.orgLabel} will be disabled on ${when}`;
    const text =
      `Your account on ${ctx.orgLabel} is scheduled to be disabled on ${when}.\n\n` +
      `If you still need access, sign in once before that date or contact your org admin.\n\n` +
      `${ctx.baseUrl}\n`;
    const html =
      `<p>Your account on <strong>${escapeHtml(ctx.orgLabel)}</strong> is scheduled to be ` +
      `disabled on <strong>${escapeHtml(when)}</strong>.</p>` +
      `<p>If you still need access, sign in once before that date or contact your org admin.</p>` +
      `<p><a href="${escapeAttr(ctx.baseUrl)}">${escapeHtml(ctx.baseUrl)}</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  user_disabled: ((payload: UserDisablePayload, ctx) => {
    const when = formatDate(payload.autoDisableAt);
    const subject = `Your account on ${ctx.orgLabel} has been disabled`;
    const text =
      `Your account on ${ctx.orgLabel} was disabled on ${when}.\n\n` +
      `Contact your org admin if you believe this was in error.\n`;
    const html =
      `<p>Your account on <strong>${escapeHtml(ctx.orgLabel)}</strong> was disabled on ` +
      `<strong>${escapeHtml(when)}</strong>.</p>` +
      `<p>Contact your org admin if you believe this was in error.</p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  editor_feature_created: ((payload: EditorFeatureCreatedPayload, ctx) => {
    const editorUrl = `${ctx.baseUrl}/items/${payload.editorId}`;
    const dataLayerUrl = `${ctx.baseUrl}/items/${payload.dataLayerId}`;
    const subject = `New submission on "${payload.editorTitle}": ${payload.summary}`;
    const what = addedWhat(payload.featureCount);
    const text =
      `${payload.createdByName} added ${what} through "${payload.editorTitle}".\n\n` +
      `Layer: ${payload.dataLayerTitle}\n` +
      `Summary: ${payload.summary}\n\n` +
      `Editor: ${editorUrl}\n` +
      `Data layer: ${dataLayerUrl}\n`;
    const html =
      `<p><strong>${escapeHtml(payload.createdByName)}</strong> added ${what} ` +
      `through <strong>${escapeHtml(payload.editorTitle)}</strong>.</p>` +
      `<ul>` +
      `<li>Layer: ${escapeHtml(payload.dataLayerTitle)}</li>` +
      `<li>Summary: ${escapeHtml(payload.summary)}</li>` +
      `</ul>` +
      `<p><a href="${escapeAttr(editorUrl)}">Open the editor</a> · ` +
      `<a href="${escapeAttr(dataLayerUrl)}">open the data layer</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  data_collection_feature_created: ((
    payload: DataCollectionFeatureCreatedPayload,
    ctx,
  ) => {
    const deploymentUrl = `${ctx.baseUrl}/items/${payload.dataCollectionId}`;
    const dataLayerUrl = `${ctx.baseUrl}/items/${payload.dataLayerId}`;
    const subject = `New field submission on "${payload.dataCollectionTitle}": ${payload.summary}`;
    const what = addedWhat(payload.featureCount);
    const text =
      `${payload.createdByName} added ${what} through your "${payload.dataCollectionTitle}" field deployment.\n\n` +
      `Layer: ${payload.dataLayerTitle}\n` +
      `Summary: ${payload.summary}\n\n` +
      `Deployment: ${deploymentUrl}\n` +
      `Data layer: ${dataLayerUrl}\n`;
    const html =
      `<p><strong>${escapeHtml(payload.createdByName)}</strong> added ${what} ` +
      `through your <strong>${escapeHtml(payload.dataCollectionTitle)}</strong> ` +
      `field deployment.</p>` +
      `<ul>` +
      `<li>Layer: ${escapeHtml(payload.dataLayerTitle)}</li>` +
      `<li>Summary: ${escapeHtml(payload.summary)}</li>` +
      `</ul>` +
      `<p><a href="${escapeAttr(deploymentUrl)}">Open the deployment</a> · ` +
      `<a href="${escapeAttr(dataLayerUrl)}">open the data layer</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  form_submission_received: ((
    payload: FormSubmissionReceivedPayload,
    ctx,
  ) => {
    const formUrl = `${ctx.baseUrl}/items/${payload.formItemId}`;
    const submissionUrl =
      `${ctx.baseUrl}/items/${payload.formItemId}/submissions/${payload.submissionId}`;
    const subject = `New submission on "${payload.formTitle}": ${payload.summary}`;
    // Phase 1 receipt body (#190). When the trigger captured a list
    // of `{ label, value }` answers, render them as a plain table so
    // the recipient sees the whole submission inline; otherwise fall
    // back to the one-line summary used pre-#190. Both shapes ship
    // simultaneously so a queued payload from an older worker still
    // renders cleanly.
    const answers = Array.isArray(payload.answers) ? payload.answers : [];
    const answersText = answers.length
      ? answers.map((a) => `  ${a.label}: ${a.value}`).join('\n')
      : `Summary: ${payload.summary}`;
    const text =
      `${payload.submittedByName} submitted a response to "${payload.formTitle}".\n\n` +
      `${answersText}\n\n` +
      `View submission: ${submissionUrl}\n` +
      `Form: ${formUrl}\n`;
    const answersHtml = answers.length
      ? `<table cellpadding="6" cellspacing="0" border="0" ` +
        `style="border-collapse:collapse;margin:8px 0;font-size:14px;">` +
        answers
          .map(
            (a) =>
              `<tr>` +
              `<td style="border-bottom:1px solid #e5e7eb;color:#374151;` +
              `font-weight:600;vertical-align:top;padding-right:12px;">` +
              `${escapeHtml(a.label)}</td>` +
              `<td style="border-bottom:1px solid #e5e7eb;color:#111827;` +
              `vertical-align:top;white-space:pre-wrap;">` +
              `${escapeHtml(a.value)}</td>` +
              `</tr>`,
          )
          .join('') +
        `</table>`
      : `<ul><li>Summary: ${escapeHtml(payload.summary)}</li></ul>`;
    const html =
      `<p><strong>${escapeHtml(payload.submittedByName)}</strong> submitted a response ` +
      `to <strong>${escapeHtml(payload.formTitle)}</strong>.</p>` +
      answersHtml +
      `<p><a href="${escapeAttr(submissionUrl)}">View submission</a> &middot; ` +
      `<a href="${escapeAttr(formUrl)}">open the form</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  data_collection_schema_break: ((
    payload: DataCollectionSchemaBreakPayload,
    ctx,
  ) => {
    const deploymentUrl = `${ctx.baseUrl}/items/${payload.dataCollectionId}`;
    const dataLayerUrl = `${ctx.baseUrl}/items/${payload.dataLayerId}`;
    const droppedSummary =
      payload.droppedLayerKeys.length > 0
        ? `Dropped: ${payload.droppedLayerKeys.join(', ')}`
        : '';
    const geomSummary =
      payload.geometryChangedLayerKeys.length > 0
        ? `Geometry changed: ${payload.geometryChangedLayerKeys.join(', ')}`
        : '';
    const subject = `Action needed: "${payload.dataCollectionTitle}" offline copies will fail to sync`;
    const text =
      `${payload.changedByName} just changed "${payload.dataLayerTitle}" in a way that breaks ` +
      `field offline copies of your "${payload.dataCollectionTitle}" deployment.\n\n` +
      (droppedSummary ? `${droppedSummary}\n` : '') +
      (geomSummary ? `${geomSummary}\n` : '') +
      `\n` +
      `Field users with offline copies of this deployment will see a "DBMS table not found" or ` +
      `geometry-mismatch error on their next sync. Ask them to rebuild their offline area, or wait ` +
      `until you've revised the deployment yourself before they reconnect.\n\n` +
      `Deployment: ${deploymentUrl}\n` +
      `Data layer: ${dataLayerUrl}\n`;
    const breakBullets =
      `<ul>` +
      (droppedSummary
        ? `<li>${escapeHtml(droppedSummary)}</li>`
        : '') +
      (geomSummary ? `<li>${escapeHtml(geomSummary)}</li>` : '') +
      `</ul>`;
    const html =
      `<p><strong>${escapeHtml(payload.changedByName)}</strong> just changed ` +
      `<strong>${escapeHtml(payload.dataLayerTitle)}</strong> in a way that breaks ` +
      `field offline copies of your <strong>${escapeHtml(payload.dataCollectionTitle)}</strong> ` +
      `deployment.</p>` +
      breakBullets +
      `<p>Field users with offline copies of this deployment will see a "DBMS table not found" ` +
      `or geometry-mismatch error on their next sync. Ask them to rebuild their offline area, or ` +
      `wait until you've revised the deployment yourself before they reconnect.</p>` +
      `<p><a href="${escapeAttr(deploymentUrl)}">Open the deployment</a> &middot; ` +
      `<a href="${escapeAttr(dataLayerUrl)}">open the data layer</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  comment_mentioned: ((payload: CommentMentionedPayload, ctx) => {
    const itemUrl =
      `${ctx.baseUrl}/items/${payload.itemId}` +
      `?comments=1&thread=${encodeURIComponent(payload.threadId)}`;
    const subject = `${payload.mentionedByName} mentioned you on "${payload.itemTitle}"`;
    const text =
      `${payload.mentionedByName} mentioned you in a comment on "${payload.itemTitle}" on ${ctx.orgLabel}.\n\n` +
      `"${payload.snippet}"\n\n` +
      `Open the conversation: ${itemUrl}\n`;
    const html =
      `<p><strong>${escapeHtml(payload.mentionedByName)}</strong> mentioned you in a comment on ` +
      `<strong>${escapeHtml(payload.itemTitle)}</strong> on ${escapeHtml(ctx.orgLabel)}.</p>` +
      `<blockquote style="margin:12px 0;padding:8px 12px;border-left:3px solid #cbd5e1;color:#334155;">` +
      `${escapeHtml(payload.snippet)}</blockquote>` +
      `<p><a href="${escapeAttr(itemUrl)}">Open the conversation</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  storage_threshold: ((
    payload: { threshold?: number; usedBytes?: number; limitBytes?: number },
    ctx,
  ) => {
    const pct = Number(payload.threshold) || 0;
    const used = formatBytes(Number(payload.usedBytes) || 0);
    const limit = formatBytes(Number(payload.limitBytes) || 0);
    const subject =
      pct >= 100
        ? `Storage is full on ${ctx.orgLabel}`
        : `Storage on ${ctx.orgLabel} is ${pct}% full`;
    const lead =
      pct >= 100
        ? `${ctx.orgLabel} has used all of its storage (${used} of ${limit}). New uploads are refused until space is freed or the limit is raised. Exports still work.`
        : `${ctx.orgLabel} has used ${used} of ${limit} (${pct}%). Delete files or layers you no longer need, or ask for a higher limit before uploads start to be refused.`;
    const url = `${ctx.baseUrl}/admin`;
    const text = `${lead}\n\nOpen the admin area: ${url}\n`;
    const html = `<p>${escapeHtml(lead)}</p><p><a href="${escapeAttr(url)}">Open the admin area</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  feed_refresh_failing: ((
    payload: { itemId?: string; itemTitle?: string; failures?: number; error?: string },
    ctx,
  ) => {
    const title = typeof payload.itemTitle === 'string' && payload.itemTitle !== '' ? payload.itemTitle : 'a layer';
    const failures = Number(payload.failures) || 3;
    const error = typeof payload.error === 'string' ? payload.error : '';
    const url =
      typeof payload.itemId === 'string' ? `${ctx.baseUrl}/items/${payload.itemId}` : `${ctx.baseUrl}/`;
    const subject = `The feed for "${title}" is failing`;
    const lead =
      `The scheduled refresh of "${title}" on ${ctx.orgLabel} has failed ${failures} times in a row. ` +
      `The layer keeps its last good data, and the refresh will try less often until it works.`;
    const text = `${lead}\n\n${error ? `Last error: ${error}\n\n` : ''}Open the layer: ${url}\n`;
    const html =
      `<p>${escapeHtml(lead)}</p>` +
      (error ? `<p>Last error: ${escapeHtml(error)}</p>` : '') +
      `<p><a href="${escapeAttr(url)}">Open the layer</a></p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  assistant_connected: ((payload: { clientName?: string; connectedAt?: string; scopes?: string; verified?: boolean }, ctx) => {
    const given = typeof payload.clientName === 'string' && payload.clientName !== '' ? payload.clientName : '';
    // A name the portal cannot vouch for is the assistant's own choice: say so,
    // so it never reads as a message from the portal.
    const name = given === '' ? 'An AI assistant' : payload.verified === false ? `An assistant calling itself "${given}"` : given;
    const when = typeof payload.connectedAt === 'string' ? formatDate(payload.connectedAt) : 'just now';
    const access = payload.scopes === 'read' ? 'It can read what you can read, and cannot change anything.' : payload.scopes === 'read, plan edits' ? 'It can read what you can read and plan changes for you to approve. Nothing changes until you approve it.' : 'It can act as you.';
    const url = `${ctx.baseUrl}/settings/connected-apps`;
    const subject = `${name} was connected to your account on ${ctx.orgLabel}`;
    const text =
      `${name} was connected to your account on ${ctx.orgLabel} on ${when}.\n\n${access}\n\n` +
      `If this was not you, disconnect it now: ${url}\n`;
    const html =
      `<p><strong>${escapeHtml(name)}</strong> was connected to your account on ` +
      `<strong>${escapeHtml(ctx.orgLabel)}</strong> on ${escapeHtml(when)}.</p>` +
      `<p>${escapeHtml(access)}</p>` +
      `<p>If this was not you, <a href="${escapeAttr(url)}">disconnect it now</a>.</p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,

  sign_in_address: ((payload: {
    kind?: string;
    alias?: string;
    host?: string;
    turnedOff?: boolean;
    reason?: string;
    aboutSecret?: boolean;
    secretKind?: string;
    expiresOn?: string;
    daysLeft?: number;
    step?: string;
    certStep?: string;
    reminder?: boolean;
    fresh?: Array<{ fingerprint?: string; notAfter?: string; notBefore?: string }>;
    gone?: string[];
  }) => {
    const alias = typeof payload.alias === 'string' ? payload.alias : '';
    const host = typeof payload.host === 'string' ? payload.host : '';
    if (payload.kind === 'cert_change') {
      const short = (f: unknown) => (typeof f === 'string' ? f.slice(0, 120) : '');
      const fresh = (payload.fresh ?? []).map(
        (c) =>
          `${short(c.fingerprint)} (${typeof c.notBefore === 'string' && Date.parse(c.notBefore) > Date.now() ? `starts ${c.notBefore.slice(0, 10)}, ` : ''}ends ${typeof c.notAfter === 'string' ? c.notAfter.slice(0, 10) : '?'})`,
      );
      const gone = (payload.gone ?? []).map(short);
      const open = `Open Admin, Sign-in, and the method's page.`;
      let subject: string;
      let line: string;
      if (payload.certStep === 'refused') {
        const why = typeof payload.reason === 'string' ? payload.reason.slice(0, 400) : '';
        subject = `The provider's metadata for ${alias} was refused`;
        line =
          `The portal read the metadata at the address of ${alias}, and its own checks refuse it: ${why} Nothing was changed, and sign-in keeps working with the certificates already held. ` +
          `Ask your identity team to fix the metadata. ${open}`;
      } else if (payload.certStep === 'unreachable') {
        subject = `The metadata address of ${alias} has not answered for 7 days`;
        line =
          `The portal looks daily at the metadata address of ${alias} for a new signing certificate, and it has not answered with usable metadata for 7 days. ` +
          `Sign-in keeps working with the certificates already held. If the provider moved the address, replace the metadata. ${open}`;
      } else if (payload.certStep === 'entity') {
        subject = `The provider of ${alias} now identifies itself differently`;
        line =
          `The metadata at the address of ${alias} names a different provider ID than the one this method was added with. Nothing was changed. ` +
          `If your identity team really did this, replace the metadata on the method's page and check the new ID; if not, treat it as suspicious. ${open}`;
      } else if (payload.certStep === 'gone') {
        subject = `A signing certificate of ${alias} is no longer in the provider's metadata`;
        line =
          `The provider's metadata no longer lists ${gone.join(', ')}, which sign-in with ${alias} still trusts, and lists no new certificate in its place. Nothing was changed. ` +
          `Ask your identity team whether this is planned. ${open}`;
      } else {
        subject = payload.reminder === true
          ? `Reminder: a new signing certificate for ${alias} still needs your approval`
          : `A new signing certificate for ${alias} needs your approval`;
        line =
          `The provider's metadata now lists a signing certificate that sign-in with ${alias} does not trust yet: ${fresh.join('; ')}. ` +
          (gone.length > 0 ? `It no longer lists ${gone.join(', ')}, which is still trusted. ` : `The certificate trusted now stays trusted too. `) +
          `Nothing was changed. If your identity team announced a certificate change, choose "Trust it" on the method's page before the old certificate stops being used; ` +
          `if not, do not. ${open}`;
      }
      return { subject, text: `${line}\n`, html: `<p>${escapeHtml(line)}</p>` };
    }
    if (payload.kind === 'secret_expiry') {
      const when = typeof payload.expiresOn === 'string' ? payload.expiresOn.slice(0, 10) : '';
      const days = typeof payload.daysLeft === 'number' ? payload.daysLeft : 0;
      const expired = payload.step === 'expired';
      const check = payload.secretKind === 'check';
      if (payload.secretKind === 'cert') {
        const subject = expired
          ? `The signing certificate of ${alias} has ended, so sign-in with it has stopped`
          : `The signing certificate of ${alias} ends on ${when}`;
        const lead = expired
          ? `The last signing certificate this method trusts ended on ${when}, so nobody can sign in through ${alias}.`
          : `The last signing certificate this method trusts ends on ${when} (${days} ${days === 1 ? 'day' : 'days'} from now). After that, nobody can sign in through ${alias}.`;
        const line = `${lead} Ask your identity team for the new metadata, then replace it on the method's page in Admin, Sign-in. If the provider already publishes a new certificate, you may only need to choose "Trust it" there.`;
        return { subject, text: `${line}\n`, html: `<p>${escapeHtml(line)}</p>` };
      }
      // What stops, in plain words, and when.
      const stops = check
        ? `the provider check for ${alias} (a person turned off at the provider is no longer cut off quickly)`
        : `sign-in with ${alias} (nobody can sign in through it)`;
      const subject = expired
        ? check
          ? `The client secret of the provider check for ${alias} ended on ${when}`
          : `Sign-in with ${alias} stopped working: its client secret ended on ${when}`
        : check
          ? `The provider check for ${alias} stops working on ${when} unless you replace its client secret`
          : `Sign-in with ${alias} stops working on ${when} unless you replace its client secret`;
      const lead = expired
        ? `The client secret entered for ${alias} ended on ${when}, so ${stops} has stopped working.`
        : `The client secret entered for ${alias} ends on ${when} (${days} ${days === 1 ? 'day' : 'days'} from now). After that, ${stops} stops working.`;
      const how = check
        ? `Make a new client secret at your provider, then enter it and its end date in Admin, Sign-in, on the method's page under the provider check.`
        : `Make a new client secret at your provider (in Microsoft Entra: App registrations, Certificates and secrets, New client secret, and copy the Value). Then enter it and its end date in Admin, Sign-in, on the method's page. If everyone is required to sign in through it, only the emergency admin can get in meanwhile.`;
      const line = `${lead} ${how} This notice was based on the end date entered in the portal; if you replaced the secret already, enter the new end date to stop these notices.`;
      return { subject, text: `${line}\n`, html: `<p>${escapeHtml(line)}</p>` };
    }
    if (payload.kind === 'provider_check_misconfigured') {
      const reason = typeof payload.reason === 'string' ? payload.reason.slice(0, 300) : '';
      const line =
        `People who sign in with ${alias} cannot be checked against your identity provider, so the check is not working. ` +
        `A person who is disabled at the provider is NOT cut off quickly until it works. ` +
        (reason !== '' ? `What happened: ${reason}. ` : `The reason was not recorded. `) +
        (payload.aboutSecret === true
          ? `This looks like a problem with the sign-in app's client secret: enter the current one in Admin, Sign-in. `
          : `Open the method's page in Admin, Sign-in to see the latest answer. `) +
        `Nobody is locked out until their time limit passes, and signing in again always works.`;
      return { subject: `The provider check for ${alias} is not working`, text: `${line}\n`, html: `<p>${escapeHtml(line)}</p>` };
    }
    const subject =
      payload.kind === 'sign_in_address_ok'
        ? `Sign-in method ${alias} is back on a public address`
        : payload.kind === 'sign_in_address_cannot_check'
          ? `The address of sign-in method ${alias} could not be checked`
          : `Sign-in method ${alias} points at a private address`;
    const line =
      payload.kind === 'sign_in_address_ok'
        ? `The address of the sign-in method ${alias} answers a public address again.`
        : payload.kind === 'sign_in_address_cannot_check'
          ? `The address ${host} of the sign-in method ${alias} has not answered for three days, so it could not be checked. Sign-in is not affected.`
          : payload.turnedOff === true
            ? `The sign-in method ${alias} was turned off because ${host} now answers a private address. Fix the address, then turn it on again in Admin, Sign-in.`
            : `The sign-in method ${alias} was left on, but ${host} now answers a private address. If you did not expect this, check the address in Admin, Sign-in.`;
    return { subject, text: `${line}\n`, html: `<p>${escapeHtml(line)}</p>` };
  }) as Renderer<unknown>,

  backup_failed: ((
    payload: {
      runId?: string;
      kind?: string;
      days?: number | null;
      from?: string | null;
      to?: string | null;
      name?: string;
      count?: number;
      badSignature?: number;
      dated?: number;
      automatic?: boolean;
      oldKeyKept?: boolean;
    },
    ctx,
  ) => {
    const runId = typeof payload.runId === 'string' ? payload.runId : '';
    if (payload.kind === 'offsite_key_changed') {
      const from = typeof payload.from === 'string' ? payload.from : 'none';
      const to = typeof payload.to === 'string' ? payload.to : 'none';
      const subject = `The off-site backup key was changed on ${ctx.orgLabel}`;
      const line =
        `The public key that off-site backup copies are encrypted to was changed. ` +
        `If you did not expect this, check Admin, Backup now.`;
      const text = `${line}\nOld fingerprint: ${from}\nNew fingerprint: ${to}\n`;
      const html =
        `<p>${escapeHtml(line)}</p>` +
        `<p>Old fingerprint: ${escapeHtml(from)}<br>New fingerprint: ${escapeHtml(to)}</p>`;
      return { subject, text, html };
    }
    if (payload.kind === 'offsite_signing_key_changed') {
      const from = typeof payload.from === 'string' ? payload.from : 'none';
      const to = typeof payload.to === 'string' ? payload.to : 'none';
      const subject = `The off-site backup signing key was changed on ${ctx.orgLabel}`;
      const kept =
        payload.oldKeyKept === false
          ? `The old verify key did not match the stored key, so it is no longer trusted: copies signed with it are set aside (kept, not deleted) by this server.`
          : `Copies signed with the old key still count as good, because its verify key is kept as one of this portal's earlier keys.`;
      const how =
        payload.automatic === true
          ? `The server replaced it by itself because the stored key could not be opened or did not match its verify key. ${kept}`
          : `An admin replaced it on Admin, Backup.`;
      const line =
        `The key this portal signs off-site backup copies with was replaced. ${how} ` +
        `Add the new verify key to your key file (Admin, Backup shows it). ` +
        `If you did not expect this, check Admin, Backup now.`;
      const text = `${line}\nOld verify key fingerprint: ${from}\nNew verify key fingerprint: ${to}\n`;
      const html =
        `<p>${escapeHtml(line)}</p>` +
        `<p>Old verify key fingerprint: ${escapeHtml(from)}<br>New verify key fingerprint: ${escapeHtml(to)}</p>`;
      return { subject, text, html };
    }
    if (payload.kind === 'offsite_set_aside') {
      const name = typeof payload.name === 'string' ? payload.name : '';
      const count = typeof payload.count === 'number' ? payload.count : 0;
      const bad = typeof payload.badSignature === 'number' ? payload.badSignature : 0;
      const dated = typeof payload.dated === 'number' ? payload.dated : 0;
      const subject = `Off-site backup copies were set aside on ${ctx.orgLabel}`;
      const line =
        `${count} off-site copies in the bucket were set aside: ${bad} not signed by this portal or not matching their signature, ` +
        `${dated} dated in the future or after the provider recorded them. ` +
        `They are kept: retention does not delete them or count them as the newest copy. Check who can write to the bucket.`;
      const text = `${line}\nCopies: ${name}\n`;
      const html = `<p>${escapeHtml(line)}</p><p>Copies: ${escapeHtml(name)}</p>`;
      return { subject, text, html };
    }
    if (payload.kind === 'offsite_retention_stopped') {
      const name = typeof payload.name === 'string' ? payload.name : '';
      const subject = `Off-site backup clean-up stopped on ${ctx.orgLabel}`;
      const line =
        `The record of an off-site copy could not be read, so this server deleted nothing from the bucket. ` +
        `Check the bucket and who can write to it.`;
      const text = `${line}\nCopy: ${name}\n`;
      const html = `<p>${escapeHtml(line)}</p><p>Copy: ${escapeHtml(name)}</p>`;
      return { subject, text, html };
    }
    if (payload.kind === 'offsite_failed') {
      const subject = `An off-site backup copy failed on ${ctx.orgLabel}`;
      const text =
        `The backup finished on this server, but its off-site copy did not upload. ` +
        `Open Admin, Backup, and read that run.\n` +
        `Run id: ${runId}\n`;
      const html =
        `<p>The backup finished on ${escapeHtml(ctx.orgLabel)}, but its off-site copy did not upload. ` +
        `Open Admin, Backup, and read that run.</p>` +
        `<p>Run id: ${escapeHtml(runId)}</p>`;
      return { subject, text, html };
    }
    if (payload.kind === 'offsite_stale') {
      const days = typeof payload.days === 'number' ? payload.days : null;
      const when =
        days === null ? 'No off-site backup copy has succeeded yet.' : `The last good off-site backup copy is ${days} days old.`;
      const subject = `No recent off-site backup on ${ctx.orgLabel}`;
      const text = `${when} Open Admin, Backup, and check the off-site settings.\n`;
      const html =
        `<p>${escapeHtml(when)} Open Admin, Backup, and check the off-site settings on ` +
        `${escapeHtml(ctx.orgLabel)}.</p>`;
      return { subject, text, html };
    }
    const subject = `A backup did not finish on ${ctx.orgLabel}`;
    const text =
      `A backup did not finish. Open Admin, Backup, and read that run.\n` +
      `Run id: ${runId}\n`;
    const html =
      `<p>A backup did not finish on ${escapeHtml(ctx.orgLabel)}. ` +
      `Open Admin, Backup, and read that run.</p>` +
      `<p>Run id: ${escapeHtml(runId)}</p>`;
    return { subject, text, html };
  }) as Renderer<unknown>,
};

/**
 * Render a notification for delivery. Returns null when the type
 * has no registered renderer (worker treats this as "fail with a
 * clear reason rather than crash").
 */
export function renderNotification(
  type: NotificationType,
  payload: unknown,
  ctx: RenderContext,
): RenderedNotification | null {
  // Validate that `type` is a known key before indexing `renderers`.
  // The DB enum guarantees this at runtime today, but CodeQL flags
  // the raw bracket-lookup as js/unvalidated-dynamic-method-call
  // because the type parameter is plumbed in from notification rows
  // that originate from external input. A hasOwnProperty gate makes
  // the safe set explicit and prevents prototype-chain method
  // dispatch (`toString`, `hasOwnProperty`, etc).
  if (!Object.prototype.hasOwnProperty.call(renderers, type)) return null;
  const r = renderers[type];
  if (!r) return null;
  return r(payload, ctx);
}

// ----- helpers -----

function humanizeType(t: string): string {
  // Item type DB values are kebab-case; render as space-separated
  // for the email body. "data-layer" -> "Data layer".
  const spaced = t.replace(/-/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString();
  } catch {
    return iso;
  }
}

/** "a feature", or "12 features" on the bulk summary notification. */
function addedWhat(featureCount: number | undefined): string {
  return typeof featureCount === 'number' && featureCount > 1
    ? `${featureCount} features`
    : 'a feature';
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(s: string): string {
  // Slightly different from escapeHtml: attribute context can't
  // tolerate raw newlines, and we already escape quotes.
  return escapeHtml(s).replace(/\n/g, ' ');
}
