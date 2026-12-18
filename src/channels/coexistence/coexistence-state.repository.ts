import { Inject, Injectable } from '@nestjs/common';
import { eq, sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { socialMediaChannels } from '../../drizzle/schema/channels.schema';
import {
  COEXISTENCE_CLAIM_STALE_MS,
  coexistenceOf,
  type CoexistenceDisconnection,
  type CoexistenceState,
  type SyncStep,
  type SyncStepError,
} from './coexistence.types';

/** `{}` as jsonb: the "no change" arm of every CASE below. */
const NONE = sql`'{}'::jsonb`;

/**
 * Reads and writes `metadata.coexistence` on a channel row.
 *
 * Every write is ONE `UPDATE ... WHERE <guard> RETURNING id`: the guard and the
 * change are evaluated by Postgres on the row's latest version, so two workers
 * (or a history chunk landing mid-call) cannot both pass a guard or overwrite
 * each other. That is what makes "each sync call succeeds once only" hold.
 * Never read, change, write back: `ChannelService.mergeServerMetadata` does,
 * and loses a concurrent chunk's progress.
 *
 * A channel without `metadata.coexistence` (a plain WhatsApp number) is never
 * written: every guard starts `metadata ? 'coexistence'`.
 */
@Injectable()
export class CoexistenceStateRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  async read(channelId: number): Promise<{
    workspaceId: string;
    platformAccountId: string;
    state: CoexistenceState;
  } | null> {
    const [row] = await this.db
      .select({
        workspaceId: socialMediaChannels.workspaceId,
        platformAccountId: socialMediaChannels.platformAccountId,
        metadata: socialMediaChannels.metadata,
      })
      .from(socialMediaChannels)
      .where(eq(socialMediaChannels.id, channelId))
      .limit(1);
    const state = coexistenceOf(row?.metadata);
    if (!row || !state) return null;
    return {
      workspaceId: row.workspaceId,
      platformAccountId: row.platformAccountId,
      state,
    };
  }

  /**
   * Take the right to make a step's one sync call. True for exactly one
   * caller: the step must be `pending`, or `calling` on a claim that is
   * stale (its worker crashed). The call is then made and `finishStep` told.
   */
  async claimStep(
    channelId: number,
    step: SyncStep,
    now: Date,
  ): Promise<boolean> {
    const cur = this.step(step);
    const staleBefore = new Date(now.getTime() - COEXISTENCE_CLAIM_STALE_MS);
    return this.run(
      channelId,
      step,
      sql`${cur} || jsonb_build_object(
        'status', 'calling'::text,
        'claimedAt', ${now.toISOString()}::text
      )`,
      sql`(
        ${cur}->>'status' = 'pending'
        OR (
          ${cur}->>'status' = 'calling'
          AND (
            ${cur}->>'claimedAt' IS NULL
            OR (${cur}->>'claimedAt')::timestamptz
               < ${staleBefore.toISOString()}::timestamptz
          )
        )
      )`,
    );
  }

  /**
   * Record how the step's call went. Pass the `now` given to `claimStep` as
   * `claimedAt`: a worker whose claim was taken over (it hung past the stale
   * limit and another worker reclaimed) then changes nothing, so it cannot
   * flip the live worker's `calling` back to `pending` and let a third worker
   * make a second call. Without `claimedAt` any `calling` step is finished.
   *
   * `status` moves only from `pending`, or from `calling` (on this claim, when
   * `claimedAt` is given): a history chunk that already set `importing`,
   * `complete` or `declined` beat the call's own write and is kept, and so is
   * the error, which belongs to the status outcome. `requestId` is written
   * whenever given and the status moves, or the stored claim is this caller's
   * (a chunk that beat the call still gets its request id). A `pending` or
   * `failed` outcome that moves the status counts as one more attempt.
   */
  async finishStep(
    channelId: number,
    step: SyncStep,
    outcome: {
      status: 'requested' | 'pending' | 'failed' | 'expired';
      requestId?: string | null;
      error?: SyncStepError | null;
      claimedAt?: Date;
    },
  ): Promise<void> {
    const cur = this.step(step);
    const hasRequestId = outcome.requestId !== undefined;
    const hasError = outcome.error !== undefined;
    const bumpsAttempts =
      outcome.status === 'pending' || outcome.status === 'failed';
    const token = outcome.claimedAt?.toISOString() ?? null;
    // This caller's claim is still the stored one (or no token was given).
    const owns = sql`(${token}::text IS NULL OR ${cur}->>'claimedAt' = ${token}::text)`;
    const moves = sql`(${cur}->>'status' = 'pending'
      OR (${cur}->>'status' = 'calling' AND ${owns}))`;
    await this.run(
      channelId,
      step,
      sql`${cur}
        || CASE WHEN ${hasRequestId}::boolean AND (${owns} OR ${moves})
             THEN jsonb_build_object('requestId', ${outcome.requestId ?? null}::text)
             ELSE ${NONE} END
        || CASE WHEN ${moves}
             THEN jsonb_build_object('status', ${outcome.status}::text)
               || CASE WHEN ${hasError}::boolean
                    THEN jsonb_build_object(
                      'error', ${JSON.stringify(outcome.error ?? null)}::jsonb)
                    ELSE ${NONE} END
               || CASE WHEN ${bumpsAttempts}::boolean
                    THEN jsonb_build_object(
                      'attempts', COALESCE((${cur}->>'attempts')::int, 0) + 1)
                    ELSE ${NONE} END
             ELSE ${NONE} END`,
    );
  }

  /**
   * A history chunk's progress. Progress only goes up (chunks arrive out of
   * order), the phase is the one of the highest progress, and status becomes
   * `complete` at 100 and `importing` before: never out of `declined` or
   * `complete`.
   */
  async recordHistoryProgress(
    channelId: number,
    p: { phase: number; progress: number },
  ): Promise<void> {
    const cur = this.step('history');
    const stored = sql`COALESCE((${cur}->>'progress')::numeric, 0)`;
    const next = sql`GREATEST(${stored}, ${p.progress}::numeric)`;
    await this.run(
      channelId,
      'history',
      sql`${cur} || jsonb_build_object(
        'progress', ${next},
        'phase', CASE
          WHEN ${p.progress}::numeric > ${stored} THEN ${p.phase}::int
          WHEN ${p.progress}::numeric = ${stored}
            THEN GREATEST(COALESCE((${cur}->>'phase')::int, ${p.phase}::int), ${p.phase}::int)
          ELSE (${cur}->>'phase')::int
        END,
        'status', CASE
          WHEN ${cur}->>'status' IN ('declined', 'complete') THEN ${cur}->>'status'
          WHEN ${next} >= 100 THEN 'complete'
          ELSE 'importing'
        END
      )`,
    );
  }

  /** The customer declined to share history. Final, unless it already completed. */
  async markHistoryDeclined(channelId: number): Promise<void> {
    const cur = this.step('history');
    await this.run(
      channelId,
      'history',
      sql`${cur} || jsonb_build_object('status', 'declined'::text)`,
      sql`${cur}->>'status' <> 'complete'`,
    );
  }

  /** A history import error. Not over a finished (`complete`/`declined`) import. */
  async recordHistoryError(
    channelId: number,
    error: SyncStepError,
  ): Promise<void> {
    const cur = this.step('history');
    await this.run(
      channelId,
      'history',
      sql`${cur} || jsonb_build_object(
        'status', 'failed'::text,
        'error', ${JSON.stringify(error)}::jsonb
      )`,
      sql`${cur}->>'status' NOT IN ('complete', 'declined')`,
    );
  }

  async recordDisconnection(
    channelId: number,
    d: CoexistenceDisconnection,
  ): Promise<void> {
    await this.db.execute(sql`
      UPDATE social_media_channels
      SET metadata = jsonb_set(
        metadata, '{coexistence,disconnection}', ${JSON.stringify(d)}::jsonb)
      WHERE id = ${channelId} AND metadata ? 'coexistence'
      RETURNING id`);
  }

  /** The step's current jsonb object, as the UPDATE sees it. */
  private step(step: SyncStep): SQL {
    return sql`(metadata->'coexistence'->${step}::text)`;
  }

  /**
   * `UPDATE ... SET step = <next> WHERE id AND has coexistence AND has step
   * AND <guard>`; true when a row changed. `next` and `guard` read the row's
   * current value through `step()`, so they see the latest committed version.
   */
  private async run(
    channelId: number,
    step: SyncStep,
    next: SQL,
    guard?: SQL,
  ): Promise<boolean> {
    const res = await this.db.execute(sql`
      UPDATE social_media_channels
      SET metadata = jsonb_set(
        metadata, ARRAY['coexistence', ${step}::text], ${next})
      WHERE id = ${channelId}
        AND metadata ? 'coexistence'
        AND metadata->'coexistence' ? ${step}::text
        ${guard ? sql`AND ${guard}` : sql``}
      RETURNING id`);
    return res.rows.length > 0;
  }
}
