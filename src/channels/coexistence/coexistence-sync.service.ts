import { Injectable, Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { ChannelService } from '../services/channel.service';
import { WhatsAppService } from '../services/whatsapp.service';
import {
  isMetaGraphError,
  isTransientMetaGraphError,
} from '../services/meta-graph';
import { CoexistenceStateRepository } from './coexistence-state.repository';
import type { CoexistenceSyncJobData } from './coexistence-sync.job';
import {
  COEXISTENCE_CLAIM_STALE_MS,
  syncDeadline,
  type CoexistenceStep,
  type HistoryStatus,
  type SyncStep,
  type SyncStepError,
  type SyncStepStatus,
} from './coexistence.types';

/** Meta's order: contacts first, history after. */
const STEPS: readonly SyncStep[] = ['stateSync', 'history'];

const SYNC_TYPE = {
  stateSync: 'smb_app_state_sync',
  history: 'history',
} as const;

/** Thrown so BullMQ retries the job after its backoff. */
export class CoexistenceRetryError extends Error {
  constructor(step: SyncStep, cause: SyncStepError) {
    super(`coexistence ${step} sync will be retried: ${cause.message}`);
    this.name = 'CoexistenceRetryError';
  }
}

export interface CoexistenceSyncOutcome {
  stateSync: SyncStepStatus;
  history: HistoryStatus;
}

/**
 * Asks Meta, once per sync type, for the contacts and the history of a number
 * just onboarded from the WhatsApp Business app. Meta honours each call only
 * once and only within 24 h of onboarding, so every call is claimed first
 * (`claimStep`) and its outcome recorded with the same claim (`finishStep`):
 * a replayed job, a second worker or a crash never makes a second call.
 */
@Injectable()
export class CoexistenceSyncService {
  private readonly logger = new Logger(CoexistenceSyncService.name);

  constructor(
    private readonly repo: CoexistenceStateRepository,
    private readonly whatsapp: WhatsAppService,
    private readonly channels: ChannelService,
  ) {}

  async run(
    data: CoexistenceSyncJobData,
    opts: { isFinalAttempt: boolean; now?: Date },
  ): Promise<CoexistenceSyncOutcome | null> {
    const { channelId, workspaceId } = data;
    const now = opts.now ?? new Date();
    const snapshot = await this.repo.read(channelId);
    if (!snapshot) return null;
    const { state, platformAccountId } = snapshot;

    if (now.getTime() >= syncDeadline(state).getTime()) {
      for (const step of STEPS) {
        if (this.isDue(state[step], now, true)) {
          await this.repo.finishStep(channelId, step, { status: 'expired' });
        }
      }
      throw new UnrecoverableError('coexistence sync window closed');
    }

    let accessToken: string | null = null;
    for (const step of STEPS) {
      if (!this.isDue(state[step], now, false)) {
        // Held by a live-looking claim: its worker may have crashed. Skipping
        // would let history go before contacts and end the job, and nothing
        // would ever take the claim back. Retry after the backoff instead:
        // by then the call is recorded, or the claim is stale and taken over.
        if (state[step].status === 'calling') this.holdOrRetry(step, opts);
        continue;
      }
      // Fetched before the claim, only once a step is due: a finished sync
      // never touches the token, and a token failure cannot strand a claim.
      accessToken ??= await this.channels.getAccessToken(
        channelId,
        workspaceId,
      );
      if (!(await this.repo.claimStep(channelId, step, now))) {
        this.holdOrRetry(step, opts);
        continue;
      }

      let requestId: string | null;
      try {
        ({ requestId } = await this.whatsapp.requestSmbAppData(
          accessToken,
          platformAccountId,
          SYNC_TYPE[step],
        ));
      } catch (err) {
        const error = this.toStepError(err);
        if (isTransientMetaGraphError(err) && !opts.isFinalAttempt) {
          await this.repo.finishStep(channelId, step, {
            status: 'pending',
            error,
            claimedAt: now,
          });
          this.logger.warn(
            `Channel ${channelId}: ${step} sync call failed, will retry: ${error.message}`,
          );
          throw new CoexistenceRetryError(step, error);
        }
        await this.repo.finishStep(channelId, step, {
          status: 'failed',
          error,
          claimedAt: now,
        });
        this.logger.warn(
          `Channel ${channelId}: ${step} sync call failed for good: ${error.message}`,
        );
        continue;
      }
      // Outside the try: a failure to record a call that succeeded is not a
      // failed call, and must not be written down as one.
      await this.repo.finishStep(channelId, step, {
        status: 'requested',
        requestId,
        claimedAt: now,
      });
    }

    const after = await this.repo.read(channelId);
    if (!after) return null;
    return {
      stateSync: after.state.stateSync.status,
      history: after.state.history.status,
    };
  }

  /**
   * Another worker holds the step's claim. Not the final attempt: retry the
   * whole job (contacts stay first). The final attempt has no retry left, so
   * the step is skipped and the next one still gets its turn.
   */
  private holdOrRetry(step: SyncStep, opts: { isFinalAttempt: boolean }): void {
    if (opts.isFinalAttempt) return;
    throw new CoexistenceRetryError(step, {
      code: null,
      message: 'the step is claimed by another worker',
    });
  }

  /**
   * `pending`, or `calling` on a stale claim (its worker is gone). With
   * `anyCalling` a `calling` step counts whatever its age: the window closed,
   * so no worker may still make the call.
   */
  private isDue(
    step: CoexistenceStep<string>,
    now: Date,
    anyCalling: boolean,
  ): boolean {
    if (step.status === 'pending') return true;
    if (step.status !== 'calling') return false;
    if (anyCalling || !step.claimedAt) return true;
    return (
      now.getTime() - Date.parse(step.claimedAt) > COEXISTENCE_CLAIM_STALE_MS
    );
  }

  private toStepError(err: unknown): SyncStepError {
    return {
      code: isMetaGraphError(err) ? err.code : null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
