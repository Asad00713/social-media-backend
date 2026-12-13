import { Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { UnrecoverableError } from 'bullmq';
import { SenderApiError, SenderClient, redact } from '../sender/sender.client';
import {
  SenderSetupService,
  type SenderSetup,
} from '../sender/sender-setup.service';
import { MarketingContactsRepository } from './marketing-contacts.repository';
import {
  MAX_FAILED_ATTEMPTS,
  decideSync,
  type ContactSyncRow,
  type SenderPayload,
  type SyncAction,
} from './marketing-payload';
import { SENDER_OPTED_OUT_STATUSES } from './sender-statuses';

export type SyncOutcome =
  | 'disabled'
  | 'none'
  | 'removed'
  /** An email change found the old address unsubscribed in Sender. */
  | 'opted_out'
  | 'unsubscribed'
  | 'upserted'
  | 'reactivated';

/**
 * Brings ONE user's Sender subscriber in line with our database: the body of
 * a MARKETING_SYNC job.
 *
 * It re-reads the user (the same one query the push cron diffs with) instead
 * of trusting the job's data, so a job that waited behind a backfill acts on
 * the state at the moment it runs. Errors are logged and sent to Sentry with
 * the user id only; `last_error` keeps the redacted message.
 */
@Injectable()
export class MarketingSyncService {
  private readonly logger = new Logger(MarketingSyncService.name);

  constructor(
    private readonly client: SenderClient,
    private readonly setup: SenderSetupService,
    private readonly repo: MarketingContactsRepository,
  ) {}

  async syncUser(userId: string): Promise<SyncOutcome> {
    if (!this.client.enabled) return 'disabled';
    const [row] = await this.repo.loadRows(userId);
    if (!row) return 'none';
    const action = decideSync(row);
    if (action.kind === 'none') return 'none';

    try {
      return await this.apply(userId, action);
    } catch (error) {
      const message = errorMessage(error);
      await this.recordFailure(userId, action, message);
      this.logger.warn(
        `Marketing sync ${action.kind} failed for user ${userId}: ${message}`,
      );
      // Sentry hears about a contact twice at most: its first failure, and
      // the one that pushes it onto the slow retry cadence. A token outage
      // during the backfill is then ~2 events per user, not one per retry.
      if (shouldReport(row)) {
        captureSyncError(error, userId, action.kind, message);
      }
      if (error instanceof SenderApiError && !error.retryable) {
        throw new UnrecoverableError(message);
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }

  private async apply(
    userId: string,
    action: Exclude<SyncAction, { kind: 'none' }>,
  ): Promise<SyncOutcome> {
    switch (action.kind) {
      case 'remove':
        // 202, or 404 meaning already gone: either way Sender no longer
        // holds the address, and only then is our copy dropped.
        await this.client.deleteSubscribers([action.email]);
        if (action.forget) await this.repo.deleteContact(userId);
        else await this.repo.markRemoved(userId, action.currentEmail!);
        return 'removed';

      case 'unsubscribe':
        // A 404 means Sender no longer holds them: nothing to unsubscribe,
        // and nothing is created.
        await this.client.unsubscribe(action.subscriberId ?? action.email);
        await this.repo.markSynced(userId, {
          email: action.email,
          hash: action.hash,
          subscriberId: null,
          clearResubscribe: false,
        });
        return 'unsubscribed';

      case 'upsert': {
        const setup = await this.setup.ensure();
        if (action.replaceEmail) {
          // An unsubscribe made in Sender (its email link) lives only on the
          // OLD subscriber; deleting it unread would lose it. The user's own
          // re-opt-in overrides it, so it is not read then.
          if (!action.reactivate) {
            const oldStatus = await this.client.getSubscriberStatus(
              action.subscriberId ?? action.replaceEmail,
            );
            if (oldStatus && SENDER_OPTED_OUT_STATUSES.has(oldStatus)) {
              await this.repo.optOutFromSender(userId);
              await this.client.deleteSubscribers([action.replaceEmail]);
              await this.repo.markRemoved(userId, action.payload.email);
              return 'opted_out';
            }
          }
          // Sender cannot change a subscriber's email (PATCH ignores it,
          // verified 2026-12-13): delete the old one, create the new one.
          await this.client.deleteSubscribers([action.replaceEmail]);
        }
        const { id } = await this.client.upsertSubscriber(
          toSenderInput(action.payload, setup),
        );
        // The user's own re-opt-in, and nothing else: unsubscribe is sticky
        // in Sender, so only an explicit ACTIVE brings them back.
        if (action.reactivate) {
          await this.client.reactivate(
            id ??
              (action.replaceEmail ? null : action.subscriberId) ??
              action.payload.email,
          );
        }
        await this.repo.markSynced(userId, {
          email: action.payload.email,
          hash: action.hash,
          subscriberId: id,
          clearResubscribe: action.reactivate,
        });
        return action.reactivate ? 'reactivated' : 'upserted';
      }
    }
  }

  private async recordFailure(
    userId: string,
    action: Exclude<SyncAction, { kind: 'none' }>,
    message: string,
  ): Promise<void> {
    const email =
      action.kind === 'upsert' ? action.payload.email : action.email;
    try {
      // No hash: a failure never advances what counts as "pushed".
      await this.repo.markFailed(userId, { email, error: message });
    } catch (error) {
      this.logger.error(
        `Could not record the marketing sync failure for user ${userId}: ${errorMessage(error)}`,
      );
    }
  }
}

/** First failure of this contact, or the one that crosses the threshold. */
function shouldReport(row: ContactSyncRow): boolean {
  const before = row.contactStatus === 'failed' ? row.contactAttempts : 0;
  return before === 0 || before + 1 === MAX_FAILED_ATTEMPTS;
}

/** The payload with field TITLES swapped for Sender field NAMES. */
export function toSenderInput(payload: SenderPayload, setup: SenderSetup) {
  const fields: Record<string, string | number> = {};
  for (const [title, value] of Object.entries(payload.fields)) {
    const name = setup.fieldNames[title as keyof SenderSetup['fieldNames']];
    if (name) fields[name] = value;
  }
  return {
    email: payload.email,
    firstname: payload.firstname,
    lastname: payload.lastname,
    fields,
    groups: [setup.groupId],
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof SenderApiError) return error.message;
  const raw = error instanceof Error ? error.message : String(error);
  return redact(raw, null);
}

/** Sentry with the user id only: never the email, the body or the token. */
export function captureSyncError(
  error: unknown,
  userId: string | null,
  op: string,
  message: string,
): void {
  try {
    Sentry.withScope((scope) => {
      if (userId) scope.setUser({ id: userId });
      scope.setTag('marketing_op', op);
      if (error instanceof SenderApiError) {
        scope.setTag('sender_status', String(error.status));
      }
      // A fresh Error carrying the redacted message: the original may hold
      // a request body or a driver detail.
      Sentry.captureException(new Error(message));
    });
  } catch {
    // Observability must never change the outcome.
  }
}
