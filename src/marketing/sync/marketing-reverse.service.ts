import { Injectable, Logger } from '@nestjs/common';
import { SenderClient, redact } from '../sender/sender.client';
import { MarketingContactsRepository } from './marketing-contacts.repository';
import { optOutHash } from './marketing-payload';
import { captureSyncError } from './marketing-sync.service';

/** Sender statuses that mean "do not market to this address". */
export const SENDER_OPTED_OUT_STATUSES = new Set([
  'unsubscribed',
  'bounced',
  'spam_reported',
]);

/** Sender's largest page (`limit`, verified 2026-12-13). */
export const REVERSE_PAGE_SIZE = 1000;
/** 100k subscribers; far past the free plan's 2,500. A runaway guard. */
const MAX_PAGES = 100;

/**
 * The hourly reverse sync. Webhooks are paid-plan only on Sender, so this
 * polls: page through every subscriber and opt out, with source `sender`,
 * each user whose PUSHED email Sender reports as unsubscribed, bounced or
 * spam-reported.
 *
 * It only ever SETS an opt-out (the SQL requires `marketing_opt_out_at IS
 * NULL`); it never clears one, so it can never re-subscribe anybody. The
 * flipped contacts get the opted-out hash, so the push cron does not PATCH
 * them again (a bounced subscriber stays `bounced` in Sender).
 */
@Injectable()
export class MarketingReverseService {
  private readonly logger = new Logger(MarketingReverseService.name);

  constructor(
    private readonly client: SenderClient,
    private readonly repo: MarketingContactsRepository,
  ) {}

  async runReverse(): Promise<void> {
    if (!this.client.enabled) return;
    const startedAt = new Date();
    const runId = await this.repo.startRun('reverse');
    try {
      const optedOut = new Set<string>();
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const res = await this.client.listSubscribers(page, REVERSE_PAGE_SIZE);
        for (const s of res.items) {
          if (SENDER_OPTED_OUT_STATUSES.has(s.status)) optedOut.add(s.email);
        }
        if (page >= res.lastPage) break;
      }

      const flipped =
        optedOut.size > 0
          ? await this.repo.markOptedOutBySender([...optedOut], startedAt)
          : [];
      for (const f of flipped) {
        await this.repo.markSynced(f.userId, {
          email: f.email,
          hash: optOutHash(f.email),
          subscriberId: null,
          clearResubscribe: false,
        });
      }
      await this.repo.finishRun(runId, {
        status: 'ok',
        pushed: flipped.length,
        failed: 0,
        error: null,
      });
      if (flipped.length > 0) {
        this.logger.log(
          `Marketing reverse sync: ${flipped.length} user(s) opted out from Sender`,
        );
      }
    } catch (error) {
      const message = redact(
        error instanceof Error ? error.message : String(error),
        null,
      );
      await this.repo
        .finishRun(runId, {
          status: 'failed',
          pushed: 0,
          failed: 0,
          error: message,
        })
        .catch(() => undefined);
      this.logger.error(`Marketing reverse sync failed: ${message}`);
      captureSyncError(error, null, 'reverse', message);
      // Not rethrown: the next hourly tick retries.
    }
  }
}
