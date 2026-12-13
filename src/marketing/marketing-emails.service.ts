import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { MarketingOptOutSource } from '../drizzle/schema';
import { SenderClient } from './sender/sender.client';
import { MarketingContactsRepository } from './sync/marketing-contacts.repository';
import { MarketingSyncQueue } from './sync/marketing-sync.queue';

/** GET/PUT /users/me/marketing-emails (the API contract). */
export interface MarketingEmailsResponse {
  subscribed: boolean;
  /** marketing_opt_out_at; null while subscribed. */
  updatedAt: string | null;
  source: MarketingOptOutSource | null;
}

/**
 * The user's own marketing-email switch.
 *
 * Off sets the opt-out (source `user`); on is the explicit re-opt-in, the
 * ONLY path that leads to `subscriber_status: ACTIVE` in Sender (it writes
 * the durable re-opt-in flag the processor acts on). Both enqueue an
 * immediate job; in disabled mode the database is still written and the
 * first push run after the token arrives picks it up.
 */
@Injectable()
export class MarketingEmailsService {
  private readonly logger = new Logger(MarketingEmailsService.name);

  constructor(
    private readonly repo: MarketingContactsRepository,
    private readonly queue: MarketingSyncQueue,
    private readonly client: SenderClient,
  ) {}

  async get(userId: string): Promise<MarketingEmailsResponse> {
    const state = await this.repo.getMarketingEmails(userId);
    if (!state) throw new NotFoundException('User not found');
    return {
      subscribed: state.optOutAt === null,
      updatedAt: state.optOutAt ? state.optOutAt.toISOString() : null,
      source: state.source ?? null,
    };
  }

  async set(
    userId: string,
    subscribed: boolean,
  ): Promise<MarketingEmailsResponse> {
    const changed = subscribed
      ? await this.repo.optIn(userId)
      : await this.repo.optOut(userId);
    if (changed && this.client.enabled) {
      try {
        await this.queue.enqueueNow(userId);
      } catch (error) {
        // The choice is saved; the next push run (at most 5 minutes) sends
        // it. Failing the request here would only make the user retry.
        this.logger.warn(
          `Could not enqueue the marketing sync for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return this.get(userId);
  }
}
