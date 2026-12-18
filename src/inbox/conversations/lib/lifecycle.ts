import type { ConversationKind } from './thread-key';

/**
 * A conversation is in All ('open') or snoozed ('later'). Done was removed in
 * 0111 (spec 2026-12-17, Part 3): nothing moves a conversation between tabs on
 * its own, except Later returning to All when its time or its "until they
 * reply" condition comes.
 */
export type ConversationStatus = 'open' | 'later';

/**
 * A stored status as the code reads it. 'later' stays; anything else, the
 * pre-0111 'to_reply' / 'done' an old process may still write, is 'open'.
 */
export function normalizeStatus(
  raw: string | null | undefined,
): ConversationStatus {
  return raw === 'later' ? 'later' : 'open';
}

export interface LifecycleState {
  status: ConversationStatus;
  laterUntil: Date | null;
  laterUntilReply: boolean;
  assigneeUserId: string | null;
  assignedByUserId: string | null;
  assignedAt: Date | null;
  lastInboundAt: Date | null;
  lastOutboundAt: Date | null;
}

export interface ThreadFacts {
  kind: ConversationKind;
  lastInboundAt: Date | null;
  /** Any from_me row. */
  lastOutboundAt: Date | null;
  /** from_me rows with no authored_by_user_id. Unused since Done went. */
  lastPlatformOutboundAt: Date | null;
  /** authored_by_user_id of the latest from_me row; null when unauthored or absent. */
  lastOutboundAuthorId?: string | null;
  /** Inbound, replied_at IS NULL, not deleted, not hidden. Unused since Done went. */
  unansweredInbound: number;
  /** Inbound with status IN ('unread', 'needs_reply'). Unused since Done went. */
  openLegacyInbound: number;
}

export type SyncIntent =
  | { kind: 'refresh' }
  | { kind: 'outbound'; userId: string; at: Date }
  | {
      kind: 'manual';
      userId: string;
      status?: ConversationStatus;
      laterUntil?: Date | null;
      laterUntilReply?: boolean;
      assignee?: { userId: string | null };
    }
  | { kind: 'wake'; laterUntil: Date };

export interface LifecycleResult {
  next: LifecycleState;
  /** A Later conversation came back to All because the person wrote. */
  reopened: boolean;
}

const CLEAR_LATER = { laterUntil: null, laterUntilReply: false } as const;

function initialState(): LifecycleState {
  return {
    status: 'open',
    laterUntil: null,
    laterUntilReply: false,
    assigneeUserId: null,
    assignedByUserId: null,
    assignedAt: null,
    lastInboundAt: null,
    lastOutboundAt: null,
  };
}

/**
 * Pure transition of a conversation's lifecycle. The order of the numbered
 * steps is load-bearing.
 */
export function applyLifecycle(
  prev: LifecycleState | null,
  facts: ThreadFacts,
  intent: SyncIntent,
  now: Date,
): LifecycleResult {
  // 0. base; a legacy stored status reads as open
  const next: LifecycleState = prev
    ? { ...prev, status: normalizeStatus(prev.status) }
    : initialState();
  let reopened = false;

  // 1. a newer inbound wakes a Later-until-reply
  if (
    prev &&
    facts.lastInboundAt &&
    (!prev.lastInboundAt || facts.lastInboundAt > prev.lastInboundAt) &&
    next.status === 'later' &&
    next.laterUntilReply
  ) {
    Object.assign(next, { status: 'open' }, CLEAR_LATER);
    reopened = true;
  }

  switch (intent.kind) {
    case 'manual': {
      if (intent.status === 'open') {
        Object.assign(next, { status: 'open' }, CLEAR_LATER);
      } else if (intent.status === 'later') {
        Object.assign(next, {
          status: 'later',
          laterUntil: intent.laterUntil ?? null,
          laterUntilReply: intent.laterUntilReply ?? false,
        });
      }
      if (intent.assignee) {
        const to = intent.assignee.userId;
        Object.assign(
          next,
          to === null
            ? { assigneeUserId: null, assignedByUserId: null, assignedAt: null }
            : {
                assigneeUserId: to,
                assignedByUserId: intent.userId,
                assignedAt: now,
              },
        );
      }
      break;
    }
    case 'wake': {
      if (
        next.status === 'later' &&
        next.laterUntil?.getTime() === intent.laterUntil.getTime()
      ) {
        Object.assign(next, { status: 'open' }, CLEAR_LATER);
      }
      break;
    }
    // A send (ours or on the platform) never changes the status.
    case 'outbound':
    case 'refresh':
      break;
  }

  // 2. facts win for the denormalised timestamps
  next.lastInboundAt = facts.lastInboundAt;
  next.lastOutboundAt = facts.lastOutboundAt;
  return { next, reopened };
}
