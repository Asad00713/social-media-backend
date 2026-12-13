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
  decideSync,
  type SenderPayload,
  type SyncAction,
} from './marketing-payload';

export type SyncOutcome =
  | 'disabled'
  | 'none'
  | 'removed'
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
      captureSyncError(error, userId, action.kind, message);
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
        await this.client.deleteSubscribers([action.email]);
        await this.repo.markRemoved(userId);
        return 'removed';

      case 'unsubscribe':
        // A 404 means Sender no longer holds them: nothing to unsubscribe,
        // and nothing is created.
        await this.client.unsubscribe(action.email);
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
          await this.client.reactivate(action.payload.email);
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
    const hash = action.kind === 'remove' ? null : action.hash;
    try {
      await this.repo.markFailed(userId, { email, hash, error: message });
    } catch (error) {
      this.logger.error(
        `Could not record the marketing sync failure for user ${userId}: ${errorMessage(error)}`,
      );
    }
  }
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
