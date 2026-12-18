import type { JobsOptions } from 'bullmq';

/** The one job on `QUEUES.WHATSAPP_COEXISTENCE`: starts the one-time Meta sync. */
export const COEXISTENCE_SYNC_JOB = 'coexistence-sync';

export interface CoexistenceSyncJobData {
  channelId: number;
  workspaceId: string;
}

/**
 * One job per onboarding of a channel. The id carries `onboardedAt`, so
 * reconnecting the same number later (a new 24 h window) starts a fresh job,
 * while a replayed enqueue of the same onboarding is a no-op.
 *
 * No ':' in the id: BullMQ 5 accepts one in a custom id only when it splits into
 * exactly three parts, and refuses it outright in the next major.
 *
 * Retries are delayed (exponential from 1 min): 1 + 2 + … + 256 min ≈ 17 h, which
 * stays inside Meta's 24 h window. The handler enforces the hard stop itself.
 */
export function coexistenceSyncJobOptions(
  channelId: number,
  onboardedAt: Date,
): JobsOptions {
  return {
    jobId: `wa-coex-${channelId}-${onboardedAt.getTime()}`,
    attempts: 10,
    backoff: { type: 'exponential', delay: 60_000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  };
}
