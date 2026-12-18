/**
 * WhatsApp Business app "coexistence": the state of the two one-time Meta sync
 * calls (`smb_app_data` for contacts, and for history) that follow onboarding a
 * number that is also used in the WhatsApp Business app.
 *
 * It lives in `social_media_channels.metadata.coexistence` (no schema change),
 * and the frontend reads it from there as-is. Times are ISO strings: they sit
 * inside jsonb, which has no timestamp type.
 */

export const ONBOARDING_TYPES = ['business_app', 'new_number'] as const;
export type OnboardingType = (typeof ONBOARDING_TYPES)[number];

export type SyncStepStatus =
  | 'pending'
  | 'calling'
  | 'requested'
  | 'failed'
  | 'expired';
export type HistoryStatus =
  | SyncStepStatus
  | 'importing'
  | 'complete'
  | 'declined';
export type SyncStep = 'stateSync' | 'history';

export interface SyncStepError {
  code: number | null;
  message: string;
}

export interface CoexistenceStep<S> {
  requestId: string | null;
  status: S;
  attempts: number;
  claimedAt: string | null;
  error: SyncStepError | null;
}

export interface CoexistenceHistory extends CoexistenceStep<HistoryStatus> {
  progress: number;
  phase: number | null;
}

export interface CoexistenceDisconnection {
  event: string;
  reason: string | null;
  initiatedBy: string | null;
  at: string;
}

export interface CoexistenceState {
  onboardedAt: string;
  stateSync: CoexistenceStep<SyncStepStatus>;
  history: CoexistenceHistory;
  disconnection?: CoexistenceDisconnection;
}

/** Meta lets each sync call be made only within 24 h of onboarding. */
export const COEXISTENCE_SYNC_WINDOW_MS = 86_400_000;
/** Stop this long before the window closes, so a late retry never races it. */
export const COEXISTENCE_SYNC_SAFETY_MS = 600_000;
/** A `calling` claim older than this belongs to a crashed worker. */
export const COEXISTENCE_CLAIM_STALE_MS = 300_000;
/** Meta's error code when the customer declined to share history. */
export const HISTORY_DECLINED_CODE = 2593109;

function pendingStep(): CoexistenceStep<'pending'> {
  return {
    requestId: null,
    status: 'pending',
    attempts: 0,
    claimedAt: null,
    error: null,
  };
}

export function initialCoexistenceState(onboardedAt: Date): CoexistenceState {
  return {
    onboardedAt: onboardedAt.toISOString(),
    stateSync: pendingStep(),
    history: { ...pendingStep(), progress: 0, phase: null },
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The coexistence state of a channel's `metadata`, or null when it has none. */
export function coexistenceOf(metadata: unknown): CoexistenceState | null {
  if (!isRecord(metadata)) return null;
  const c = metadata.coexistence;
  if (
    !isRecord(c) ||
    typeof c.onboardedAt !== 'string' ||
    !isRecord(c.stateSync) ||
    !isRecord(c.history)
  ) {
    return null;
  }
  return c as unknown as CoexistenceState;
}

/** The last moment a sync call may still be made. */
export function syncDeadline(state: CoexistenceState): Date {
  return new Date(
    Date.parse(state.onboardedAt) +
      COEXISTENCE_SYNC_WINDOW_MS -
      COEXISTENCE_SYNC_SAFETY_MS,
  );
}
