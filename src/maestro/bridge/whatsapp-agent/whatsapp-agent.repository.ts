import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import type { DbType } from '../../../drizzle/db';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import {
  maestroChannelLinks,
  maestroWhatsAppAgents,
  users,
  WHATSAPP_AGENT_POLLABLE_STATUSES,
  type MaestroWhatsAppAgent,
  type WhatsAppAgentStatus,
} from '../../../drizzle/schema';

/** The link external id for an agent row. Stable, known at connect time. */
export function agentExternalId(agentRowId: string): string {
  return `wa-agent:${agentRowId}`;
}

/** What the poll supervisor needs per row. */
export interface PollableAgent {
  id: string;
  userId: string;
  email: string | null;
  apiKeyEncrypted: string;
  /** Decimal string of the signed 64-bit offset; null = never polled. */
  pollOffset: string | null;
  connectedAt: Date;
  status: WhatsAppAgentStatus;
  agentId: string | null;
}

/** Public state of a connection -- never the key or its fingerprint. */
export interface WhatsAppAgentState {
  id: string;
  linkId: string;
  status: WhatsAppAgentStatus;
  profileName: string | null;
  connectedAt: Date;
  lastInboundAt: Date | null;
  lastErrorCode: number | null;
}

const LIVE = [...WHATSAPP_AGENT_POLLABLE_STATUSES];

/** Fields that wipe the secret. Used for broken AND disconnected. */
const WIPE_KEY = { apiKeyEncrypted: null, keyFingerprint: null } as const;

function toState(r: MaestroWhatsAppAgent): WhatsAppAgentState {
  return {
    id: r.id,
    linkId: r.linkId,
    status: r.status,
    profileName: r.creatorProfileName,
    connectedAt: r.connectedAt,
    lastInboundAt: r.lastInboundAt,
    lastErrorCode: r.lastErrorCode,
  };
}

/**
 * Every read and write of `maestro_whatsapp_agents`. Times are written from
 * JS (`new Date()`), never `DEFAULT now()`: the columns are `timestamp`
 * without a zone and a session in a non-UTC zone would store local wall time
 * that Drizzle then reads as UTC -- the backlog cut-off would move by hours.
 *
 * Status transitions are conditional updates (`WHERE status IN (...)`), so a
 * transition that already happened elsewhere matches no row: that is what
 * makes "notify once per broken key" and "welcome on the first hello" hold
 * under concurrency without a lock.
 */
@Injectable()
export class WhatsAppAgentRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  async listPollable(): Promise<PollableAgent[]> {
    const rows = await this.db
      .select({
        id: maestroWhatsAppAgents.id,
        userId: maestroWhatsAppAgents.userId,
        email: users.email,
        apiKeyEncrypted: maestroWhatsAppAgents.apiKeyEncrypted,
        pollOffset: maestroWhatsAppAgents.pollOffset,
        connectedAt: maestroWhatsAppAgents.connectedAt,
        status: maestroWhatsAppAgents.status,
        agentId: maestroWhatsAppAgents.agentId,
      })
      .from(maestroWhatsAppAgents)
      .innerJoin(users, eq(users.id, maestroWhatsAppAgents.userId))
      .where(
        and(
          inArray(maestroWhatsAppAgents.status, LIVE),
          isNotNull(maestroWhatsAppAgents.apiKeyEncrypted),
        ),
      );
    return rows.map((r) => ({
      ...r,
      apiKeyEncrypted: r.apiKeyEncrypted as string,
      pollOffset: r.pollOffset === null ? null : r.pollOffset.toString(),
    }));
  }

  /**
   * After a 200 or 204: clear the failure streak and, on a 200, store the
   * new offset. Only ever called AFTER the messages were enqueued.
   */
  async recordPoll(
    id: string,
    p: { nextOffset?: string; agentId?: string | null },
  ): Promise<void> {
    await this.db
      .update(maestroWhatsAppAgents)
      .set({
        lastPolledAt: new Date(),
        consecutiveFailures: 0,
        ...(p.nextOffset !== undefined
          ? { pollOffset: BigInt(p.nextOffset) }
          : {}),
        ...(p.agentId
          ? {
              agentId: sql`COALESCE(${maestroWhatsAppAgents.agentId}, ${p.agentId})`,
            }
          : {}),
      })
      .where(
        and(
          eq(maestroWhatsAppAgents.id, id),
          inArray(maestroWhatsAppAgents.status, LIVE),
        ),
      );
  }

  async recordFailure(
    id: string,
    code: number | null,
    message: string,
  ): Promise<void> {
    await this.db
      .update(maestroWhatsAppAgents)
      .set({
        lastPolledAt: new Date(),
        lastErrorCode: code,
        lastError: message.slice(0, 300),
        consecutiveFailures: sql`${maestroWhatsAppAgents.consecutiveFailures} + 1`,
      })
      .where(eq(maestroWhatsAppAgents.id, id));
  }

  /**
   * live -> broken, wiping the key. Returns the row only when THIS call made
   * the transition, so the caller notifies exactly once.
   */
  async markBroken(
    id: string,
    code: number | null,
    message: string,
  ): Promise<{ id: string; userId: string } | null> {
    const [row] = await this.db
      .update(maestroWhatsAppAgents)
      .set({
        ...WIPE_KEY,
        status: 'broken',
        lastErrorCode: code,
        lastError: message.slice(0, 300),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(maestroWhatsAppAgents.id, id),
          inArray(maestroWhatsAppAgents.status, LIVE),
        ),
      )
      .returning({
        id: maestroWhatsAppAgents.id,
        userId: maestroWhatsAppAgents.userId,
      });
    return row ?? null;
  }

  async findById(id: string): Promise<MaestroWhatsAppAgent | null> {
    const [row] = await this.db
      .select()
      .from(maestroWhatsAppAgents)
      .where(eq(maestroWhatsAppAgents.id, id))
      .limit(1);
    return row ?? null;
  }

  /**
   * An inbound message from the creator: remember its latest participant id
   * (ids can change, manual §Stability) and flip awaiting_hello -> active.
   * `firstHello` is true only for the call that made that flip.
   */
  async recordInbound(
    id: string,
    p: { from: string; profileName?: string | null },
  ): Promise<{ firstHello: boolean }> {
    const now = new Date();
    const flipped = await this.db
      .update(maestroWhatsAppAgents)
      .set({ status: 'active', updatedAt: now })
      .where(
        and(
          eq(maestroWhatsAppAgents.id, id),
          eq(maestroWhatsAppAgents.status, 'awaiting_hello'),
        ),
      )
      .returning({ id: maestroWhatsAppAgents.id });
    await this.db
      .update(maestroWhatsAppAgents)
      .set({
        creatorParticipantId: p.from.slice(0, 128),
        ...(p.profileName ? { creatorProfileName: p.profileName } : {}),
        lastInboundAt: now,
      })
      .where(
        and(
          eq(maestroWhatsAppAgents.id, id),
          inArray(maestroWhatsAppAgents.status, LIVE),
        ),
      );
    return { firstHello: flipped.length > 0 };
  }

  async findLiveByUser(userId: string): Promise<MaestroWhatsAppAgent | null> {
    const [row] = await this.db
      .select()
      .from(maestroWhatsAppAgents)
      .where(
        and(
          eq(maestroWhatsAppAgents.userId, userId),
          ne(maestroWhatsAppAgents.status, 'disconnected'),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async findByFingerprint(
    fingerprint: string,
  ): Promise<MaestroWhatsAppAgent | null> {
    const [row] = await this.db
      .select()
      .from(maestroWhatsAppAgents)
      .where(eq(maestroWhatsAppAgents.keyFingerprint, fingerprint))
      .limit(1);
    return row ?? null;
  }

  /**
   * Bind a validated key to this user, replacing any connection they had
   * (one WhatsApp agent per Schedura user): the old row is disconnected with
   * its key wiped and its link revoked, then a new link + row are created.
   * One transaction, so a user never has zero-or-two live rows mid-way.
   */
  async connect(p: {
    userId: string;
    workspaceId: string;
    apiKeyEncrypted: string;
    keyFingerprint: string;
  }): Promise<WhatsAppAgentState> {
    return this.db.transaction(async (tx) => {
      const now = new Date();
      const old = await tx
        .update(maestroWhatsAppAgents)
        .set({ ...WIPE_KEY, status: 'disconnected', updatedAt: now })
        .where(
          and(
            eq(maestroWhatsAppAgents.userId, p.userId),
            ne(maestroWhatsAppAgents.status, 'disconnected'),
          ),
        )
        .returning({ linkId: maestroWhatsAppAgents.linkId });
      if (old.length) {
        await tx
          .update(maestroChannelLinks)
          .set({ status: 'revoked', updatedAt: now })
          .where(
            inArray(
              maestroChannelLinks.id,
              old.map((o) => o.linkId),
            ),
          );
      }

      const id = randomUUID();
      const [link] = await tx
        .insert(maestroChannelLinks)
        .values({
          userId: p.userId,
          channel: 'whatsapp',
          externalId: agentExternalId(id),
          displayName: 'WhatsApp agent',
          defaultWorkspaceId: p.workspaceId,
          status: 'active',
          metadata: {},
          linkedAt: now,
          updatedAt: now,
        })
        .returning({ id: maestroChannelLinks.id });
      const [row] = await tx
        .insert(maestroWhatsAppAgents)
        .values({
          id,
          linkId: link.id,
          userId: p.userId,
          apiKeyEncrypted: p.apiKeyEncrypted,
          keyFingerprint: p.keyFingerprint,
          status: 'awaiting_hello',
          connectedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return toState(row);
    });
  }

  /** Disconnect the user's connection: key + fingerprint wiped, link revoked. */
  async disconnect(userId: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      const now = new Date();
      const rows = await tx
        .update(maestroWhatsAppAgents)
        .set({ ...WIPE_KEY, status: 'disconnected', updatedAt: now })
        .where(
          and(
            eq(maestroWhatsAppAgents.userId, userId),
            ne(maestroWhatsAppAgents.status, 'disconnected'),
          ),
        )
        .returning({ linkId: maestroWhatsAppAgents.linkId });
      if (rows.length) {
        await tx
          .update(maestroChannelLinks)
          .set({ status: 'revoked', updatedAt: now })
          .where(
            inArray(
              maestroChannelLinks.id,
              rows.map((r) => r.linkId),
            ),
          );
      }
      return rows.length;
    });
  }

  async stateForUser(userId: string): Promise<WhatsAppAgentState | null> {
    const row = await this.findLiveByUser(userId);
    return row ? toState(row) : null;
  }

  /** State per link id, for `GET /maestro/bridge/links`. */
  async statesForLinks(
    linkIds: string[],
  ): Promise<Map<string, WhatsAppAgentState>> {
    if (!linkIds.length) return new Map();
    const rows = await this.db
      .select()
      .from(maestroWhatsAppAgents)
      .where(inArray(maestroWhatsAppAgents.linkId, linkIds));
    return new Map(rows.map((r) => [r.linkId, toState(r)]));
  }
}
