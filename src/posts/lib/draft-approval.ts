import { ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { ApprovalPolicy } from '../../drizzle/schema/workspace.schema';
import { isComposerRow } from './publish-metadata';
import { parseRule } from './recurrence';
import { refusal } from './refusal';

/**
 * Draft approvals ("Needs approval" in the composer's Post section).
 *
 * The request lives on the draft itself, in `posts.metadata.approval`, so no
 * migration is needed. The `ready_at` / `ready_by_id` columns were looked at
 * and NOT reused: "ready" is a flag anyone may set on their own draft and a
 * trigger clears it when the post leaves 'draft', while an approval must be
 * granted by someone else and must survive into 'scheduled'.
 *
 * An approval covers the content that was approved. Its fingerprint is kept
 * with the grant; any later change to the caption, media, per-channel content,
 * channel list, publisher-read metadata or repeat rule voids it, and the post
 * needs approving again.
 */

/** The capability an approver needs (ADMIN and OWNER today). */
export const APPROVE_CAPABILITY = 'posts:approve' as const;

/**
 * Decision: whoever asked for the approval may not grant it, even when their
 * role could. "Sara approves it first" (Figma 4263:15046) is someone else.
 * Flip to true to let an admin approve their own request.
 */
export const ALLOW_SELF_APPROVAL = false;

export interface DraftApproval {
  required: true;
  requestedById: string;
  requestedAt: string;
  approvedById: string | null;
  approvedAt: string | null;
  /** Fingerprint of the content the grant covers; null until approved. */
  approvedFingerprint: string | null;
  /**
   * An approver sent the draft back. Kept beside the request, not in place of
   * it: the draft is still awaiting approval, and the author needs the reason
   * to know what to change. Cleared when the author resubmits.
   */
  rejectedById: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  /**
   * Added by the workspace approval policy when the draft was created, not
   * asked for by the author. An approver cannot switch it off while the
   * policy still covers the author.
   */
  byPolicy?: true;
  /**
   * When the approvers were told about a policy request. A policy request is
   * written silently on the first save; the author's "Send for approval"
   * tells the approvers once and stamps this.
   */
  notifiedAt?: string;
}

/** The row-shaped content an approval covers. */
export interface ApprovableContent {
  content: string | null | undefined;
  mediaItems: unknown;
  platformContent: unknown;
  targets:
    | ReadonlyArray<{ channelId?: string | number | null }>
    | null
    | undefined;
  /**
   * The row's `metadata` as it will be stored (or is stored). Required, not
   * optional: a caller that forgot it would fingerprint differently from one
   * that passed it, and every grant would read as stale - or, worse, a caller
   * that always left it out would let a metadata-only edit keep its grant.
   */
  metadata: unknown;
}

/**
 * Metadata keys that do NOT void a grant. Everything else on `metadata` is
 * covered, because the scheduled publish hands the shared metadata to the
 * publishers (`sharedMetadataFor`): a legacy row's `firstComment`, `thread`,
 * `poll*`, `title`, `altText`, `collaborators`, `tagPeople`, the TikTok and
 * YouTube flags, and the composer's `hashtags` / `mentions` / `linkPreview`.
 * An allow-list of the harmless keys rather than a list of the dangerous
 * ones: a publisher that starts reading a new key is covered by default.
 *
 * These are filing, bookkeeping and server state that no publisher reads:
 * the approval itself, where the post came from, its campaign and labels,
 * the first-week tags, the "a time per channel" family, import markers.
 * `schedule` is handled on its own (only its repeat rule counts), and so is
 * the composer's draft `title` (the draft's name, never published).
 */
const NON_VOIDING_METADATA_KEYS: ReadonlySet<string> = new Set([
  'approval',
  'source',
  'campaignId',
  'campaignSlot',
  'labels',
  'firstWeekSlot',
  'suggestedAt',
  'imageCredit',
  'scheduleGroupId',
  'syncedFrom',
  'syncedAt',
]);

/** A publish report (`mediaWarning`, ...) - written by the publish, not the author. */
const WARNING_KEY = /^[a-z][A-Za-z0-9]*Warning$/;
/** Mastodon's content warning IS content, despite the name. */
const CONTENT_WARNING_KEY = 'contentWarning';

/**
 * The repeat rule a row's `schedule` carries, without the series state the
 * server owns (place, anchor, time, the index of each variation), plus the
 * rotating channels' wordings. Null for a post that does not repeat. The
 * time itself never counts: moving a post is not a content change.
 */
function repeatOf(schedule: unknown): unknown {
  if (!schedule || typeof schedule !== 'object') return null;
  const recurrence = (schedule as { recurrence?: unknown }).recurrence;
  const rule = parseRule(recurrence);
  if (!rule) return null;
  const variations = (recurrence as { variations?: unknown }).variations;
  const wordings: Record<string, unknown> = {};
  if (variations && typeof variations === 'object') {
    for (const [platform, v] of Object.entries(
      variations as Record<string, unknown>,
    )) {
      const source = (v ?? {}) as { text?: unknown; thread?: unknown };
      wordings[platform] = { text: source.text, thread: source.thread };
    }
  }
  return { rule, variations: wordings };
}

/** The part of `metadata` an approval covers (see NON_VOIDING_METADATA_KEYS). */
export function approvableMetadata(metadata: unknown): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {};
  }
  const m = metadata as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(m)) {
    if (NON_VOIDING_METADATA_KEYS.has(key)) continue;
    if (key !== CONTENT_WARNING_KEY && WARNING_KEY.test(key)) continue;
    if (key === 'schedule') continue;
    if (key === 'title' && isComposerRow(m)) continue;
    out[key] = value;
  }
  const repeat = repeatOf(m.schedule);
  if (repeat) out.repeat = repeat;
  return out;
}

export type ApprovalState = 'none' | 'pending' | 'approved';

/** The approval stored on a post's metadata, or null when none is required. */
export function readApproval(metadata: unknown): DraftApproval | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = (metadata as Record<string, unknown>).approval;
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (a.required !== true || typeof a.requestedById !== 'string') return null;
  return {
    required: true,
    requestedById: a.requestedById,
    requestedAt: typeof a.requestedAt === 'string' ? a.requestedAt : '',
    approvedById: typeof a.approvedById === 'string' ? a.approvedById : null,
    approvedAt: typeof a.approvedAt === 'string' ? a.approvedAt : null,
    approvedFingerprint:
      typeof a.approvedFingerprint === 'string' ? a.approvedFingerprint : null,
    // Rows written before rejections existed have none of these keys.
    rejectedById: typeof a.rejectedById === 'string' ? a.rejectedById : null,
    rejectedAt: typeof a.rejectedAt === 'string' ? a.rejectedAt : null,
    rejectionReason:
      typeof a.rejectionReason === 'string' ? a.rejectionReason : null,
    ...(a.byPolicy === true ? { byPolicy: true as const } : {}),
    ...(typeof a.notifiedAt === 'string' ? { notifiedAt: a.notifiedAt } : {}),
  };
}

/**
 * The metadata as the approval rules read it. Under policy `none` approvals
 * do not exist, so a request or grant still on the row - written before the
 * switch, by the old frontend while `none` was the default, or by a save
 * racing the switch - is inert: the `approval` key is dropped. Any other
 * policy (or none known) leaves the metadata as it is.
 *
 * Every send-time guard (`assertApprovedFor`, `approvalForPart`,
 * `assertPolicyAllowsDirectSend`), the send-back decision, every
 * carry-forward (`carryApproval`) and every copy reads through this, so a
 * leftover never blocks a send and is not written forward: the next save
 * drops it.
 */
export function effectiveMetadata<T>(
  policy: ApprovalPolicy | null | undefined,
  metadata: T,
): T {
  if (policy !== 'none') return metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return metadata;
  }
  if (!('approval' in metadata)) return metadata;
  const rest: Record<string, unknown> = { ...metadata };
  delete rest.approval;
  return rest as T;
}

/** The approval a post carries, as the rules read it: none under `none`. */
export function effectiveApproval(
  policy: ApprovalPolicy | null | undefined,
  metadata: unknown,
): DraftApproval | null {
  return readApproval(effectiveMetadata(policy, metadata));
}

export function newApprovalRequest(
  userId: string,
  now: Date = new Date(),
  opts: { byPolicy?: boolean } = {},
): DraftApproval {
  return {
    required: true,
    requestedById: userId,
    requestedAt: now.toISOString(),
    approvedById: null,
    approvedAt: null,
    approvedFingerprint: null,
    rejectedById: null,
    rejectedAt: null,
    rejectionReason: null,
    ...(opts.byPolicy ? { byPolicy: true as const } : {}),
  };
}

/**
 * A rejection withdraws any grant: a draft that was approved and is then sent
 * back must not stay schedulable on the strength of the earlier approval.
 * The request itself is kept, so the draft still reads as awaiting approval.
 */
export function newRejection(
  approval: DraftApproval,
  userId: string,
  reason: string,
  now: Date = new Date(),
): DraftApproval {
  return {
    ...approval,
    approvedById: null,
    approvedAt: null,
    approvedFingerprint: null,
    rejectedById: userId,
    rejectedAt: now.toISOString(),
    rejectionReason: reason,
  };
}

/** Forgets a rejection, so a resubmitted draft is not still shown as rejected. */
export function clearRejection(approval: DraftApproval): DraftApproval {
  return {
    ...approval,
    rejectedById: null,
    rejectedAt: null,
    rejectionReason: null,
  };
}

/** 403 code: the workspace approval policy forbids this action. */
export const APPROVAL_REQUIRED_BY_POLICY = 'APPROVAL_REQUIRED_BY_POLICY';

/** 403 code: the workspace approval policy is `none`, so approvals do not exist. */
export const APPROVALS_OFF = 'APPROVALS_OFF';

/**
 * The 403 for asking, approving or sending back while the workspace policy
 * is `none`, in the `{ statusCode, error, code, message }` shape.
 */
export function approvalsOffRefusal(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: APPROVALS_OFF,
    message: 'Approvals are off in this workspace.',
  });
}

/**
 * Why a campaign, evergreen or drip activation is refused under the policy.
 * Under `everyone` an ADMIN is covered too, so only the owner can launch.
 */
export function activationNeedsApproverMessage(
  policy: 'members' | 'everyone',
): string {
  return policy === 'everyone'
    ? 'Your workspace needs approval before posts go out. Ask the workspace owner to launch this.'
    : 'Your workspace needs approval before posts go out. Ask an admin or the owner to launch this.';
}

/** The policy's 403, in the `{ statusCode, error, code, message }` shape. */
export function approvalRequiredByPolicy(message: string): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: APPROVAL_REQUIRED_BY_POLICY,
    message,
  });
}

/**
 * The workspace approval policy at send time. A covered author's post must
 * carry an approval request (and `assertApprovedFor` then demands the grant);
 * a post with none at all (never saved, or saved before the policy changed)
 * is refused the same way an ungranted request is. Call immediately before
 * `assertApprovedFor`.
 */
export function assertPolicyAllowsDirectSend(
  covers: boolean,
  metadata: unknown,
): void {
  if (covers && readApproval(metadata) === null) {
    throw refusal(
      'This post needs approval before it can be scheduled or published.',
      'APPROVAL_REQUIRED',
    );
  }
}

/**
 * JSON with object keys sorted, for values that came out of JSON (a request
 * body or a jsonb column). jsonb does not keep key order, so a plain
 * JSON.stringify of the stored copy and of the same content sent again would
 * differ. Hand-written rather than a package: it only ever sees parsed JSON,
 * which keeps it to the four cases below.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/**
 * What an approval covers: the caption, the media, every channel's own
 * content and settings, which channels it goes to, the metadata a publisher
 * reads and the repeat rule. The per-channel delivery state on `targets` is
 * left out on purpose — publishing changes it.
 */
export function contentFingerprint(c: ApprovableContent): string {
  const channels = [
    ...new Set((c.targets ?? []).map((t) => String(t?.channelId ?? ''))),
  ].sort();
  const meta = approvableMetadata(c.metadata);
  const body = canonicalJson({
    text: c.content ?? '',
    media: c.mediaItems ?? [],
    per: c.platformContent ?? {},
    channels,
    // Left out when empty, so a row with no covered metadata keeps the
    // fingerprint it was granted under before metadata was covered.
    ...(Object.keys(meta).length ? { meta } : {}),
  });
  return createHash('sha256').update(body).digest('hex');
}

export function approvalState(
  approval: DraftApproval | null,
  fingerprint: string,
): ApprovalState {
  if (!approval) return 'none';
  return approval.approvedAt && approval.approvedFingerprint === fingerprint
    ? 'approved'
    : 'pending';
}

/** The approvals board's three buckets. */
export type ApprovalBucket = 'awaiting' | 'rejected' | 'approved';

/** Where one request sits on the board, and the facts that put it there. */
export interface ApprovalPlacement {
  approval: DraftApproval;
  state: ApprovalState;
  bucket: ApprovalBucket;
  showRejection: boolean;
  stale: boolean;
}

/**
 * The one rule for which bucket a draft's request belongs in. The board,
 * the "Approvals off" dialog's pending count and the count the switch
 * reports all read it, so the three can never disagree. Null when the row's
 * `approval` is not a usable request.
 */
export function placeApproval(
  row: ApprovableContent,
): ApprovalPlacement | null {
  const approval = readApproval(row.metadata);
  if (!approval) return null;
  const state = approvalState(approval, contentFingerprint(row));
  // An approval that was granted and then edited reads as `pending`,
  // because the fingerprint no longer matches. Keeping the grant's own
  // stamp is what separates "never approved" from "approved, then
  // edited" - the board says so, and both need an approver.
  const stale = state === 'pending' && !!approval.approvedAt;
  // A grant and a rejection never show together: approving clears the
  // rejection, and a rejection withdraws the grant. The state decides
  // which one is live, the same way the per-draft view does.
  const showRejection = !!approval.rejectedAt && state !== 'approved';
  const bucket: ApprovalBucket = showRejection
    ? 'rejected'
    : state === 'approved'
      ? 'approved'
      : 'awaiting';
  return { approval, state, bucket, showRejection, stale };
}

/**
 * Refuses to let a post that needs approval go out without one that covers
 * exactly this content. Call before any write, job or publisher call.
 */
export function assertApprovedFor(
  metadata: unknown,
  content: ApprovableContent,
): void {
  const approval = readApproval(metadata);
  if (!approval) return;
  if (!approval.approvedAt) {
    throw refusal(
      'This post needs approval before it can be scheduled or published.',
      'APPROVAL_REQUIRED',
    );
  }
  if (approval.approvedFingerprint !== contentFingerprint(content)) {
    throw refusal(
      'This post changed after it was approved. It needs approving again before it can be scheduled or published.',
      'APPROVAL_STALE',
    );
  }
}

/**
 * The `approval` key to write back when a post's content is rewritten
 * wholesale (the composer replaces `metadata` on every save). The request is
 * kept; a grant that no longer matches the new content is withdrawn.
 * Returns {} when the post needs no approval.
 */
export function carryApproval(
  existingMetadata: unknown,
  next: ApprovableContent,
): { approval?: DraftApproval } {
  const approval = readApproval(existingMetadata);
  if (!approval) return {};
  if (
    approval.approvedAt &&
    approval.approvedFingerprint !== contentFingerprint(next)
  ) {
    return {
      approval: {
        ...approval,
        approvedById: null,
        approvedAt: null,
        approvedFingerprint: null,
      },
    };
  }
  return { approval };
}

/**
 * The `approval` key for one part of a post that is being split ("a time
 * per channel": one row per distinct time).
 *
 * An approval covers the content that was approved — the whole draft — so
 * the whole is checked first and refused exactly as `assertApprovedFor`
 * refuses it. A grant that covers the whole covers each part of it, so the
 * part's copy is re-pinned to the part's own fingerprint: re-scheduling that
 * sibling later, unchanged, is still approved, and any later edit to it
 * voids its grant the usual way. A request not yet granted never gets here.
 */
export function approvalForPart(
  existingMetadata: unknown,
  whole: ApprovableContent,
  part: ApprovableContent,
): { approval?: DraftApproval } {
  assertApprovedFor(existingMetadata, whole);
  const approval = readApproval(existingMetadata);
  if (!approval) return {};
  const scoped: DraftApproval = {
    ...approval,
    approvedFingerprint: contentFingerprint(part),
  };
  // The part's own guard, against the copy it will be stored with.
  assertApprovedFor({ approval: scoped }, part);
  return { approval: scoped };
}

/** A metadata object from a client, with any `approval` it tried to set removed. */
export function withoutApproval<T extends Record<string, unknown>>(
  metadata: T | null | undefined,
): Omit<T, 'approval'> | undefined {
  if (!metadata) return undefined;
  const rest: Record<string, unknown> = { ...metadata };
  delete rest.approval;
  return rest as Omit<T, 'approval'>;
}
