// Mirrors the numbers a workspace already talks to (WhatsApp Business-app
// contacts and WhatsApp DM chats) into its contacts, at most once per
// KNOWN_SYNC_EVERY_MS per workspace per server.
//
// Hand-rolled on purpose: it is our own read of our own tables. The sync is an
// insert-only mirror under the workspace's contacts lock and cap (see
// insertKnownPeople); a failed run is logged by workspace id and error name
// only, never its text, and never fails the request that triggered it.

import { Inject, Injectable, Logger } from '@nestjs/common';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { errName } from './contact-errors';
import { insertKnownPeople, tryLockContacts } from './contacts.queries';
import { KNOWN_SYNC_EVERY_MS } from './lib/contact-rules';

/** Workspaces remembered; the oldest run is forgotten first. */
export const SYNC_MEMORY_MAX = 5_000;

@Injectable()
export class KnownPeopleSyncService {
  private readonly logger = new Logger(KnownPeopleSyncService.name);
  private readonly lastRun = new Map<string, number>();

  /** The clock. A field so a spec can move time. */
  now: () => number = () => Date.now();

  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  /** Runs the sync when it is due. Never throws: a list must load without it. */
  async syncIfDue(workspaceId: string): Promise<void> {
    const last = this.lastRun.get(workspaceId);
    if (last !== undefined && this.now() - last <= KNOWN_SYNC_EVERY_MS) return;
    try {
      const inserted = await this.syncNow(workspaceId);
      if (inserted !== null) this.remember(workspaceId);
    } catch (err) {
      // A failure backs off like a success, so a persistent one cannot rerun on every list.
      this.remember(workspaceId);
      this.logger.error(
        `Known-people sync failed for workspace ${workspaceId} (${errName(err)})`,
      );
    }
  }

  /** Rows inserted; null when another writer holds the workspace lock (nothing ran). */
  syncNow(workspaceId: string): Promise<number | null> {
    return this.db.transaction(async (tx) => {
      if (!(await tryLockContacts(tx, workspaceId))) return null;
      return insertKnownPeople(tx, workspaceId);
    });
  }

  private remember(workspaceId: string): void {
    // Re-inserting moves the key to the end, so the first key is the oldest.
    this.lastRun.delete(workspaceId);
    this.lastRun.set(workspaceId, this.now());
    while (this.lastRun.size > SYNC_MEMORY_MAX) {
      const oldest = this.lastRun.keys().next().value as string;
      this.lastRun.delete(oldest);
    }
  }
}
