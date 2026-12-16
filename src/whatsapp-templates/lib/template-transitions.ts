// What a status change from Meta does to a template row (spec §3.3, §5.8,
// §5.12): one pure planner shared by sync and (Task 11) the status webhook.
// Hand-written: these are this product's own lifecycle rules.

import type {
  NewWhatsAppMessageTemplate,
  WhatsAppMessageTemplate,
  WhatsAppTemplateCategory,
  WhatsAppTemplateRowStatus,
} from '../../drizzle/schema/whatsapp-templates.schema';
import type { WhatsAppTemplateEventData } from '../../drizzle/schema/whatsapp-template-records.schema';
import type { NewTemplateEvent } from '../template-events.service';

const HOUR_MS = 60 * 60 * 1000;

/** How long Meta pauses a template for low quality; RATE_LIMITING has no end. */
const PAUSE_MS: Record<StatusUpdate['pauseReason'] & string, number | null> = {
  FIRST_PAUSE: 3 * HOUR_MS,
  SECOND_PAUSE: 6 * HOUR_MS,
  RATE_LIMITING_PAUSE: null,
};

const NOTIFY_STATUSES = ['APPROVED', 'REJECTED', 'PAUSED', 'DISABLED'] as const;
type NotifyStatus = (typeof NOTIFY_STATUSES)[number];

/** Statuses after which Meta keeps the name locked for 30 days. */
const LOCKING_STATUSES = ['DELETED', 'PENDING_DELETION'];

/**
 * Statuses a template only reaches after it was approved: a row first seen in
 * one of them was approved at some point (its name locks when deleted).
 */
const AFTER_APPROVAL_STATUSES = [
  'APPROVED',
  'PAUSED',
  'DISABLED',
  'REINSTATED',
  'UNARCHIVED',
  'DELETED',
  'PENDING_DELETION',
];

/** Whether Meta locks the name of a template in this status (case-insensitive). */
export function isLockingStatus(status: string): boolean {
  return LOCKING_STATUSES.includes(status.trim().toUpperCase());
}

/** Whether a template in this status must have been approved before. */
export function impliesApproved(status: string): boolean {
  return AFTER_APPROVAL_STATUSES.includes(status.trim().toUpperCase());
}

export interface StatusUpdate {
  status: string;
  category?: string;
  /** `undefined` leaves the column; `null` / `NONE` clear it. */
  reason?: string | null;
  rejectionInfo?: { reason: string; recommendation: string | null };
  pauseReason?: 'FIRST_PAUSE' | 'SECOND_PAUSE' | 'RATE_LIMITING_PAUSE';
  disableDate?: Date;
  at: Date;
}

export interface StatusPlan {
  patch: Partial<NewWhatsAppMessageTemplate>;
  event: Omit<NewTemplateEvent, 'templateId' | 'workspaceId'> | null;
  notify: NotifyStatus | null;
  lock: boolean;
}

/**
 * Map a webhook event's `reason` onto what we persist.
 *
 * Three distinct inputs, three distinct outcomes:
 * - `undefined` (field omitted entirely) → `undefined`: don't touch the column.
 * - `null` (Meta explicitly cleared it, e.g. on a delete-scheduled transition)
 *   → `null`: write the clear.
 * - `'NONE'` (Meta's sentinel for "no reason") → `null`: same as an explicit clear.
 *
 * `null` and `undefined` look identical after `?.`/`??` collapse them, which is
 * exactly the bug this function exists to prevent: a webhook that explicitly
 * clears a rejection reason must not be silently treated as "said nothing."
 */
export function resolveRejectionReason(
  reason: string | null | undefined,
): string | null | undefined {
  if (reason === undefined) return undefined;
  if (reason === null || reason === 'NONE') return null;
  return reason;
}

/** Drops `undefined` and `null` values so the event's jsonb holds only facts. */
function facts(data: Record<string, unknown>): WhatsAppTemplateEventData {
  return Object.fromEntries(
    Object.entries(data).filter(([, v]) => v !== undefined && v !== null),
  ) as WhatsAppTemplateEventData;
}

/**
 * The row patch, History event, notification and name lock that one status
 * update from Meta implies. The fields are patched even when the status is the
 * same (Meta may add a reason later); the event and the notification only
 * come with a real change.
 *
 * Pause fields: set when PAUSED and Meta said which pause (sync's list does
 * not, so a sync never wipes what the webhook stored); cleared on any other
 * status. `disabledAt`: Meta's date when given, else the moment the row first
 * became DISABLED; a repeated DISABLED without a date leaves it.
 */
export function planStatusUpdate(
  row: Pick<
    WhatsAppMessageTemplate,
    'status' | 'category' | 'requestedCategory' | 'firstApprovedAt'
  >,
  u: StatusUpdate,
): StatusPlan {
  const status = u.status.trim().toUpperCase();
  const changed = status !== row.status;
  const reason = resolveRejectionReason(u.reason);

  const patch: Partial<NewWhatsAppMessageTemplate> = {
    status: status as WhatsAppTemplateRowStatus,
    metaUpdatedAt: u.at,
    updatedAt: u.at,
  };
  if (u.category !== undefined) {
    patch.category = u.category.toUpperCase() as WhatsAppTemplateCategory;
  }
  if (reason !== undefined) patch.rejectionReason = reason;
  if (u.rejectionInfo !== undefined) patch.rejectionInfo = u.rejectionInfo;

  if (status === 'PAUSED') {
    if (u.pauseReason !== undefined) {
      const ms = PAUSE_MS[u.pauseReason];
      patch.pauseReason = u.pauseReason;
      patch.pausedUntil = ms === null ? null : new Date(u.at.getTime() + ms);
    }
  } else {
    patch.pauseReason = null;
    patch.pausedUntil = null;
  }

  if (status === 'DISABLED') {
    if (u.disableDate !== undefined) patch.disabledAt = u.disableDate;
    else if (changed) patch.disabledAt = u.at;
  }

  if (status === 'APPROVED' && row.firstApprovedAt === null) {
    patch.firstApprovedAt = u.at;
  }

  const event: StatusPlan['event'] = changed
    ? {
        type: 'status_changed',
        fromStatus: row.status,
        toStatus: status,
        data: facts({
          reason,
          pauseReason: u.pauseReason,
          category: u.category?.toUpperCase() ?? row.category,
          requestedCategory: row.requestedCategory,
        }),
        actorUserId: null,
      }
    : null;

  const notify =
    changed &&
    row.status !== 'DRAFT' &&
    (NOTIFY_STATUSES as readonly string[]).includes(status)
      ? (status as NotifyStatus)
      : null;

  // Only on the move INTO a deleted status: the lock starts once. A repeat
  // (every sync while Meta still lists it) would slide it 30 days forward.
  const lock =
    changed &&
    LOCKING_STATUSES.includes(status) &&
    row.firstApprovedAt !== null;

  return { patch, event, notify, lock };
}
