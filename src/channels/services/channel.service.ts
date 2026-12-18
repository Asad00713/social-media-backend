import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { OAuthService } from './oauth.service';
import { ChannelSyncLifecycleService } from '../analytics/services/channel-sync-lifecycle.service';
import {
  GoogleOauthRevokeService,
  GOOGLE_PLATFORMS,
} from './google-oauth-revoke.service';
import { eq, and, desc, asc, sql } from 'drizzle-orm';
import { db } from '../../drizzle/db';
import { ChannelHealthNotifier } from './channel-health-notifier.service';
import {
  socialMediaChannels,
  channelRelationships,
  tokenRefreshLogs,
  oauthStates,
  NewSocialMediaChannel,
  NewChannelRelationship,
  NewTokenRefreshLog,
  SupportedPlatform,
  PLATFORM_CONFIG,
  CHANNEL_CATEGORY,
  ConnectionStatus,
  isBillablePlatform,
} from '../../drizzle/schema/channels.schema';
import { workspaceUsage } from '../../drizzle/schema';
import { channelSyncState } from '../../drizzle/schema/channel-sync-state.schema';
import { posts, type PostTarget } from '../../drizzle/schema/posts.schema';
import { AccountChannelsService } from '../../billing/services/account-channels.service';
import {
  encrypt,
  decrypt,
  maskSensitiveData,
} from '../../common/utils/encryption.util';
import {
  CreateChannelDto,
  UpdateChannelDto,
  UpdateTokensDto,
  ChannelResponseDto,
  ChannelQueryDto,
  ChannelStatsResponseDto,
} from '../dto/channel.dto';
import type { PersonRef } from '../lib/channel-health';
import { isExpiringWithin } from '../lib/channel-health';
import { loadPeople } from '../lib/people';
import { toChannelResponse } from '../lib/channel-response';
import { isDisconnected, liveChannel } from '../lib/live-channel';
import { rehomeWhatsAppTemplates } from '../lib/rehome-whatsapp-templates';
import {
  expiryFrom,
  isLongLivedPlatform,
  shouldRenew,
} from '../lib/long-lived-token';
import { blueskyAccessJwtNeedsRefresh } from '../lib/bluesky-session';
import { isTransientRefreshFailure } from '../lib/token-refresh-error';
import {
  CHANNEL_RESTORE_WINDOW_MS,
  mustDeleteOnDisconnect,
} from '../lib/disconnect-policy';
import { ChannelPauseService } from './channel-pause.service';
import { livePosts } from '../../posts/soft-delete/soft-delete';

/**
 * Shared "is this channel usable right now" predicate. A channel counts as
 * healthy when it's marked connected, active, and its token (if any) hasn't
 * expired. Used both by `createChannel`'s duplicate-connect guard and by
 * platform-specific pre-flight guards (e.g. WhatsApp Embedded Signup) that
 * need to short-circuit a healthy same-workspace duplicate before making any
 * external API calls.
 */
export function isChannelHealthy(channel: {
  connectionStatus: string | null;
  isActive: boolean | null;
  tokenExpiresAt: Date | string | null;
}): boolean {
  const tokenStillValid =
    !channel.tokenExpiresAt ||
    new Date(channel.tokenExpiresAt).getTime() > Date.now();
  return (
    channel.connectionStatus === 'connected' &&
    !!channel.isActive &&
    tokenStillValid
  );
}

/** The connect link a channel is being added through (see ConnectLinksService). */
export interface ConnectLinkMark {
  linkId: string;
  /** The address the link was sent to; null when it was created without one. */
  email: string | null;
}

export interface CreateChannelOptions {
  /** Mark a NEW channel as added through this link. A reconnect of an
   * existing channel never changes its mark. */
  connectLink?: ConnectLinkMark;
}

/**
 * Channel metadata keys a client may write through `PUT
 * channels/workspaces/:ws/:channelId`. None: every key on a channel's
 * metadata is written by a connect flow or the server, and publishers trust
 * them - Mastodon sends the bearer token to `instanceUrl`, Bluesky resolves
 * its PDS from `did`, X signs with `oauthToken`. A client that could set
 * one could send the account's token to its own host. No frontend sends
 * channel metadata on this route: the settings a person edits (nickname,
 * sidebar pin) are columns, written by PATCH .../settings. Add a key here
 * only for a pure preference that no server path reads as trusted.
 */
export const CLIENT_CHANNEL_METADATA_KEYS: ReadonlySet<string> =
  new Set<string>();

/** The part of a client's channel metadata it may write (see above). */
export function clientChannelMetadata(
  metadata: Record<string, unknown>,
  allowed: ReadonlySet<string> = CLIENT_CHANNEL_METADATA_KEYS,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => allowed.has(key)),
  );
}

@Injectable()
export class ChannelService {
  private readonly logger = new Logger(ChannelService.name);

  // Buffer time before expiration to trigger refresh (5 minutes)
  private readonly TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

  constructor(
    @Inject(forwardRef(() => OAuthService))
    private readonly oauthService: OAuthService,
    private readonly syncLifecycle: ChannelSyncLifecycleService,
    private readonly googleRevoke: GoogleOauthRevokeService,
    @Inject(forwardRef(() => AccountChannelsService))
    private readonly accountChannels: AccountChannelsService,
    private readonly health: ChannelHealthNotifier,
    // Releases the posts a disconnected channel held when a reconnect
    // revives its row.
    private readonly heldPosts: ChannelPauseService,
  ) {}

  // ==========================================================================
  // Channel CRUD Operations
  // ==========================================================================

  /**
   * Create a new channel (after OAuth callback). With `options.connectLink` a
   * newly inserted channel is marked as added through that link; an existing
   * channel that is reconnected keeps whatever mark it already has.
   */
  async createChannel(
    workspaceId: string,
    userId: string,
    dto: CreateChannelDto,
    options?: CreateChannelOptions,
  ): Promise<ChannelResponseDto> {
    // Check for duplicate
    const existing = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.workspaceId, workspaceId),
          eq(socialMediaChannels.platform, dto.platform),
          eq(socialMediaChannels.platformAccountId, dto.platformAccountId),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      const existingChannel = existing[0];

      // Genuine duplicate: channel is healthy — protect against double-connect
      if (isChannelHealthy(existingChannel)) {
        throw new ConflictException(
          `This ${dto.platform} account is already connected to this workspace`,
        );
      }

      // Reconnect path: channel exists but is in a broken/inactive state
      // Update tokens, status, and profile metadata without touching identity fields.
      // Never `is_active`: false is the plan lock, and a reconnect that set it
      // true walked a locked channel straight past the channel limit. Billing
      // decides that (see releaseLockIfBillingAllows below).
      const reconnectData: Record<string, any> = {
        accessToken: encrypt(dto.accessToken),
        accountName: dto.accountName,
        connectionStatus: 'connected' as ConnectionStatus,
        lastError: null,
        updatedAt: new Date(),
      };

      if (dto.refreshToken) {
        reconnectData.refreshToken = encrypt(dto.refreshToken);
        reconnectData.refreshTokenIssuedAt = new Date();
      }
      if (dto.tokenExpiresAt) {
        reconnectData.tokenExpiresAt = new Date(dto.tokenExpiresAt);
      }
      if (dto.tokenScope !== undefined) {
        reconnectData.tokenScope = dto.tokenScope;
      }
      if (dto.permissions !== undefined) {
        reconnectData.permissions = dto.permissions;
      }
      if (dto.capabilities !== undefined) {
        reconnectData.capabilities = dto.capabilities;
      }
      if (dto.metadata !== undefined) {
        // The metadata comes fresh from the platform, but the Discord channels
        // the workspace chose for its inbox are ours: a reconnect that does
        // not set them must not drop them.
        const prev = existingChannel.metadata as Record<string, unknown> | null;
        const next = (dto.metadata ?? {}) as Record<string, unknown>;
        reconnectData.metadata =
          prev && 'inboxChannelIds' in prev && !('inboxChannelIds' in next)
            ? { ...next, inboxChannelIds: prev.inboxChannelIds }
            : dto.metadata;
      }
      if (dto.username !== undefined) {
        reconnectData.username = dto.username;
      }
      if (dto.profilePictureUrl !== undefined) {
        reconnectData.profilePictureUrl = dto.profilePictureUrl;
      }
      // A re-added Telegram bot gets a fresh webhook route (the connect flow
      // already pointed the bot at it); keeping the old id would orphan it.
      if (dto.telegramWebhookRouteId !== undefined) {
        reconnectData.telegramWebhookRouteId =
          dto.telegramWebhookRouteId ?? null;
      }

      // A channel the user disconnected (soft disconnect) comes back with its
      // history: same row, same id. It gave its slot back when it was
      // disconnected, so it must fit under the account's ceiling again -
      // checked under the same advisory lock a new channel takes.
      const isRevival = isDisconnected(existingChannel);
      // A must-delete disconnect whose finalize has claimed the row is being
      // deleted right now: reviving it would hand the new grant to that
      // delete. Retry in a moment and the account connects as a new channel.
      if (
        isRevival &&
        existingChannel.disconnectFinalizedAt &&
        mustDeleteOnDisconnect(dto.platform)
      ) {
        throw new ConflictException({
          statusCode: 409,
          message:
            'This channel is being removed after its disconnect. Try connecting it again in a minute.',
          error: 'Conflict',
          code: 'CHANNEL_BEING_REMOVED',
        });
      }
      if (isRevival) {
        Object.assign(reconnectData, {
          disconnectedAt: null,
          disconnectedByUserId: null,
          statusBeforeDisconnect: null,
          disconnectFinalizedAt: null,
          // The new grant is this person's (Google revoke groups by it).
          connectedByUserId: userId,
        });
      }
      const revivalOwnerId =
        isRevival && isBillablePlatform(dto.platform)
          ? await this.accountChannels.ownerOf(workspaceId)
          : null;

      const updated = await db.transaction(async (tx) => {
        if (revivalOwnerId) {
          await this.accountChannels.enforceWithinTransaction(
            tx,
            revivalOwnerId,
          );
        }
        const rows = await tx
          .update(socialMediaChannels)
          .set(reconnectData)
          .where(
            isRevival
              ? // Only the very disconnect read above: never a row a
                // finalize changed meanwhile.
                and(
                  eq(socialMediaChannels.id, existingChannel.id),
                  eq(socialMediaChannels.connectionStatus, 'disconnected'),
                  eq(
                    socialMediaChannels.disconnectedAt,
                    existingChannel.disconnectedAt!,
                  ),
                )
              : eq(socialMediaChannels.id, existingChannel.id),
          )
          .returning();
        if (isRevival && rows.length === 0) {
          throw new ConflictException({
            statusCode: 409,
            message:
              'This channel changed while reconnecting. Try connecting it again.',
            error: 'Conflict',
            code: 'CHANNEL_BEING_REMOVED',
          });
        }
        // The slot is counted in the same transaction as the revival.
        if (revivalOwnerId) {
          await this.incrementChannelCount(workspaceId, tx);
        }
        return rows;
      });

      // Re-fire lifecycle hook to reset sync state and enqueue fresh backfill
      await this.syncLifecycle.onChannelConnected(
        existingChannel.id,
        workspaceId,
      );

      if (isRevival) {
        // Its held posts: those still ahead go out at their time; those that
        // came due while it was disconnected are failed as missed, not sent
        // late. A failure here leaves them held (visible as such in the
        // Planner) rather than failing the reconnect.
        try {
          await this.heldPosts.releaseAfterReconnect(
            workspaceId,
            existingChannel.id,
            CHANNEL_RESTORE_WINDOW_MS,
          );
        } catch (error) {
          this.logger.error(
            `Revived channel ${existingChannel.id} but could not release its held posts: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      this.logger.log(
        `${isRevival ? 'Revived disconnected' : 'Reconnected'} ${dto.platform} channel ${existingChannel.id} for workspace ${workspaceId}`,
      );

      const row =
        existingChannel.isActive === false
          ? await this.releaseLockIfBillingAllows(
              updated[0],
              workspaceId,
              dto.platform,
            )
          : updated[0];
      return this.presentOne(row);
    }

    // No existing row — enforce the ACCOUNT channel ceiling before creating a
    // new slot. Channels are pooled across the account, so the limit spans
    // every workspace the owner has, not just this one. Integrations (cloud
    // storage, calendars) never consume a paid slot.
    //
    // The check and the insert below are separate statements, so two
    // simultaneous connects could both pass a check taken before either
    // inserted. Pooling widens that window — the two connects no longer even
    // need to target the same workspace — so the enforcement takes an advisory
    // lock keyed on the account and the insert runs in the same transaction.
    const billable = isBillablePlatform(dto.platform);
    const ownerId = billable
      ? await this.accountChannels.ownerOf(workspaceId)
      : null;

    // A NEW channel of a paid-only platform (X) needs a paid plan: 403
    // PLAN_UPGRADE_REQUIRED before anything is written. Every connect path
    // ends here, so this is the gate a bypassed OAuth start cannot skip. The
    // reconnect / revival branch above has already returned: a channel the
    // workspace holds keeps working on any plan. (Paid-only platforms are all
    // billable, so `ownerId` is set for them.)
    if (ownerId) {
      await this.accountChannels.assertPlatformAllowed(ownerId, dto.platform);
    }

    // Get platform config for defaults
    const platformConfig = PLATFORM_CONFIG[dto.platform];

    // Get max display order for this workspace
    const maxOrderResult = await db
      .select({ maxOrder: sql<number>`COALESCE(MAX(display_order), 0)` })
      .from(socialMediaChannels)
      .where(eq(socialMediaChannels.workspaceId, workspaceId));

    const nextOrder = (maxOrderResult[0]?.maxOrder || 0) + 1;

    // Create channel with encrypted tokens
    // Build channel data, conditionally adding optional fields to avoid Drizzle null errors
    const newChannel: any = {
      workspaceId,
      platform: dto.platform,
      category: CHANNEL_CATEGORY[dto.platform],
      accountType: dto.accountType,
      platformAccountId: dto.platformAccountId,
      accountName: dto.accountName,
      accessToken: encrypt(dto.accessToken),
      permissions: dto.permissions || [],
      capabilities: dto.capabilities || {
        canPost: true,
        canSchedule: true,
        canReadAnalytics: true,
        canReply: false,
        canDelete: false,
        supportedMediaTypes: platformConfig?.supportedMediaTypes || [],
        maxMediaPerPost: platformConfig?.maxMediaPerPost || 1,
        maxTextLength: platformConfig?.maxTextLength || 280,
      },
      isActive: true,
      connectionStatus: 'connected',
      metadata: dto.metadata || {},
      connectedByUserId: userId,
      displayOrder: nextOrder,
      timezone: dto.timezone || 'UTC',
    };
    if (dto.username) newChannel.username = dto.username;
    if (dto.profilePictureUrl)
      newChannel.profilePictureUrl = dto.profilePictureUrl;
    if (dto.refreshToken) {
      newChannel.refreshToken = encrypt(dto.refreshToken);
      newChannel.refreshTokenIssuedAt = new Date();
    }
    if (dto.tokenExpiresAt)
      newChannel.tokenExpiresAt = new Date(dto.tokenExpiresAt);
    if (dto.tokenScope) newChannel.tokenScope = dto.tokenScope;
    if (dto.color) newChannel.color = dto.color;
    if (dto.telegramWebhookRouteId !== undefined) {
      newChannel.telegramWebhookRouteId = dto.telegramWebhookRouteId ?? null;
    }
    if (options?.connectLink) {
      Object.assign(newChannel, {
        connectLinkId: options.connectLink.linkId,
        addedViaLinkAt: new Date(),
        addedViaLinkEmail: options.connectLink.email,
      });
    }

    const inserted = await db.transaction(async (tx) => {
      if (ownerId) {
        // Holds pg_advisory_xact_lock(account) for the rest of this
        // transaction, so a concurrent connect on the same account waits here
        // rather than racing past the ceiling.
        await this.accountChannels.enforceWithinTransaction(tx, ownerId);
      }

      const rows = await tx
        .insert(socialMediaChannels)
        .values(newChannel)
        .returning();

      // Counted INSIDE the transaction, and so under the advisory lock the
      // `enforceWithinTransaction` above holds for the rest of it. Billable
      // platforms only.
      //
      // It used to run after the commit, on the pool: a crash in between left
      // a connected channel that `channels_count` did not know about, so the
      // customer got a free slot and the limit check that reads this column
      // was wrong until something recalculated it. The revival path a hundred
      // lines up already passed its `tx` for exactly this reason - this was
      // the one site that did not.
      if (billable) {
        await this.incrementChannelCount(workspaceId, tx);
      }

      return rows;
    });

    // Initialize sync state and enqueue initial backfill
    await this.syncLifecycle.onChannelConnected(inserted[0].id, workspaceId);

    // Re-link orphaned post targets from any previously-deleted channel of
    // the same platform in this workspace. Without this, disconnect+reconnect
    // breaks every downstream feature that joins on targets[].channelId
    // (inbox poll, analytics, etc) because the IDs no longer match.
    await this.migrateOrphanedPostTargets(
      workspaceId,
      dto.platform,
      inserted[0].id,
      dto.platformAccountId,
    );

    this.logger.log(
      `Created ${dto.platform} channel for workspace ${workspaceId}: ${dto.accountName}`,
    );

    return this.presentOne(inserted[0]);
  }

  /**
   * A reconnected channel that was `is_active = false`: let BILLING decide
   * whether it comes back, by letting locked channels into any free slot
   * (AccountChannelsService.releaseFreedSlots, oldest locked first - the
   * rule of channel-lock.util.ts). With a slot free it is released - the
   * same release an upgrade gives, and how a channel deactivated for another
   * reason (YouTube data deletion) comes back on reconnect; with none, it
   * stays locked. Integrations never hold a slot, so billing never unlocks
   * them either: their flag is left as it is. Any failure leaves the lock on.
   */
  private async releaseLockIfBillingAllows(
    row: typeof socialMediaChannels.$inferSelect,
    workspaceId: string,
    platform: SupportedPlatform,
  ): Promise<typeof socialMediaChannels.$inferSelect> {
    if (!isBillablePlatform(platform)) return row;
    try {
      const ownerId = await this.accountChannels.ownerOf(workspaceId);
      await this.accountChannels.releaseFreedSlots(ownerId);
      const [fresh] = await db
        .select()
        .from(socialMediaChannels)
        .where(eq(socialMediaChannels.id, row.id))
        .limit(1);
      return fresh ?? row;
    } catch (error) {
      this.logger.warn(
        `Lock check after reconnecting channel ${row.id} failed; it stays locked: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return row;
    }
  }

  /**
   * After a channel is (re-)created, find every `posts.targets[]` entry in
   * this workspace that references the SAME platform but a now-deleted
   * `channelId`, and re-point it at the new channel id.
   *
   * Background: disconnect does a hard `DELETE` on the channel row, and the
   * subsequent reconnect inserts a brand-new row with a fresh bigserial id.
   * Posts published before the disconnect still carry the old id in their
   * JSONB `targets`. Without this migration, the inbox poller (and analytics
   * snapshotter, and anything else that joins via `targets[].channelId`)
   * finds zero historical posts after a reconnect.
   *
   * For Bluesky we additionally verify the DID in the AT URI matches the new
   * channel's platformAccountId — that's a precise account-equality check.
   * For other platforms the platformPostId doesn't encode account info, so we
   * fall back to a workspace+platform match (acceptable trade-off: only fails
   * if the user disconnected account A and connected a DIFFERENT account B
   * on the same platform, a rare flow).
   */
  private async migrateOrphanedPostTargets(
    workspaceId: string,
    platform: SupportedPlatform,
    newChannelId: number,
    newPlatformAccountId: string,
  ): Promise<void> {
    // Find live channel ids of this platform — anything else in targets[] for
    // this platform that isn't in this set is "orphaned".
    const liveChannels = await db
      .select({ id: socialMediaChannels.id })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.workspaceId, workspaceId),
          eq(socialMediaChannels.platform, platform),
        ),
      );
    const liveIds = new Set(liveChannels.map((c) => String(c.id)));

    // Pull candidate posts (anything in this workspace published in last 60d
    // — wider than the poll window so we catch slightly older content too).
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const candidates = await db
      .select({
        id: posts.id,
        targets: posts.targets,
      })
      .from(posts)
      .where(
        and(
          and(
            eq(posts.workspaceId, workspaceId),
            // jsonb-contains: at least one target on this platform
            sql`${posts.targets} @> ${JSON.stringify([{ platform }])}::jsonb`,
            // limit to posts published in window
            sql`(${posts.publishedAt} IS NULL OR ${posts.publishedAt} >= ${sixtyDaysAgo})`,
          ),
          livePosts(),
        ),
      );

    let updated = 0;
    for (const post of candidates) {
      const targets = post.targets ?? [];
      let dirty = false;
      const next: PostTarget[] = targets.map((t) => {
        if (t.platform !== platform) return t;
        if (liveIds.has(String(t.channelId))) return t; // already live
        // Bluesky-specific: verify DID match before re-linking. For other
        // platforms we trust the workspace+platform scope.
        if (platform === 'bluesky' && t.platformPostId) {
          const didMatch = t.platformPostId.match(/^at:\/\/(did:[^/]+)\//);
          if (didMatch && didMatch[1] !== newPlatformAccountId) {
            return t; // different DID, don't claim
          }
        }
        dirty = true;
        return { ...t, channelId: String(newChannelId) };
      });
      if (!dirty) continue;
      await db
        .update(posts)
        .set({ targets: next, updatedAt: new Date() })
        .where(eq(posts.id, post.id));
      updated += 1;
    }

    if (updated > 0) {
      this.logger.log(
        `Re-linked ${updated} orphaned post target(s) on workspace ${workspaceId} to ${platform} channel ${newChannelId}`,
      );
    }
  }

  /**
   * Find a channel by platform + platformAccountId across ALL workspaces.
   * Used for global bot-uniqueness enforcement (e.g. Telegram custom bots).
   */
  async findChannelByPlatformAccountGlobal(
    platform: string,
    platformAccountId: string,
  ): Promise<{ id: number } | null> {
    // A disconnected row is history: it no longer owns the bot.
    const [row] = await db
      .select({ id: socialMediaChannels.id })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.platform, platform as any),
          eq(socialMediaChannels.platformAccountId, platformAccountId),
          liveChannel(),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * Every channel row (across ALL workspaces) that holds this platform account.
   * Used by WhatsApp Embedded Signup to reject connecting a phone number that
   * another workspace already owns (webhook routing is keyed on the account id).
   */
  async findChannelsByPlatformAccountAllWorkspaces(
    platform: SupportedPlatform,
    platformAccountId: string,
  ): Promise<
    Array<{
      id: number;
      workspaceId: string;
      connectionStatus: string | null;
      isActive: boolean | null;
      tokenExpiresAt: Date | null;
    }>
  > {
    return db
      .select({
        id: socialMediaChannels.id,
        workspaceId: socialMediaChannels.workspaceId,
        connectionStatus: socialMediaChannels.connectionStatus,
        isActive: socialMediaChannels.isActive,
        tokenExpiresAt: socialMediaChannels.tokenExpiresAt,
      })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.platform, platform),
          eq(socialMediaChannels.platformAccountId, platformAccountId),
          // A disconnected row is history: it owns no webhook routing.
          liveChannel(),
        ),
      )
      .orderBy(asc(socialMediaChannels.id));
  }

  /**
   * Every live WhatsApp channel (across ALL workspaces) on this WABA. An
   * `account_update` names the WABA, not a phone number, and one WABA can hold
   * several numbers. A disconnected row is history and is left out.
   */
  async findLiveWhatsAppChannelsByWabaId(
    wabaId: string,
  ): Promise<Array<{ id: number; workspaceId: string }>> {
    const rows = await db
      .select({
        id: socialMediaChannels.id,
        workspaceId: socialMediaChannels.workspaceId,
      })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.platform, 'whatsapp'),
          sql`${socialMediaChannels.metadata}->>'wabaId' = ${wabaId}`,
          liveChannel(),
        ),
      )
      .orderBy(asc(socialMediaChannels.id));
    return rows.map((r) => ({ id: Number(r.id), workspaceId: r.workspaceId }));
  }

  /**
   * Get all channels for a workspace
   */
  async getWorkspaceChannels(
    workspaceId: string,
    query?: ChannelQueryDto,
  ): Promise<ChannelResponseDto[]> {
    const conditions = [eq(socialMediaChannels.workspaceId, workspaceId)];

    // Disconnected channels are history: no picker, filter or list offers
    // them unless it asks (the Channels page shows them to reconnect).
    if (
      !query?.includeDisconnected &&
      query?.connectionStatus !== 'disconnected'
    ) {
      conditions.push(liveChannel());
    }

    if (query?.platform) {
      conditions.push(eq(socialMediaChannels.platform, query.platform));
    }

    if (query?.connectionStatus) {
      conditions.push(
        eq(socialMediaChannels.connectionStatus, query.connectionStatus),
      );
    }

    if (query?.isActive !== undefined) {
      conditions.push(eq(socialMediaChannels.isActive, query.isActive));
    }

    const channels = await db
      .select()
      .from(socialMediaChannels)
      .where(and(...conditions))
      .orderBy(asc(socialMediaChannels.displayOrder));

    return this.presentAll(channels);
  }

  /**
   * Get a single channel by ID
   */
  async getChannelById(
    channelId: number,
    workspaceId: string,
  ): Promise<ChannelResponseDto> {
    const channel = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.id, channelId),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    if (channel.length === 0) {
      throw new NotFoundException('Channel not found');
    }

    return this.presentOne(channel[0]);
  }

  /**
   * Get channel by ID for internal use (includes access token)
   * Use this for posting operations where we need the decrypted token
   */
  async getChannelForPosting(channelId: number): Promise<{
    id: number;
    workspaceId: string;
    platform: SupportedPlatform;
    platformAccountId: string;
    accessToken: string | null;
    refreshToken: string | null;
    accountName: string;
    username: string | null;
    profilePictureUrl: string | null;
    metadata: Record<string, any> | null;
  }> {
    const channel = await db
      .select()
      .from(socialMediaChannels)
      .where(eq(socialMediaChannels.id, channelId))
      .limit(1);

    if (channel.length === 0) {
      throw new NotFoundException('Channel not found');
    }

    const ch = channel[0];

    return {
      id: ch.id,
      workspaceId: ch.workspaceId,
      platform: ch.platform as SupportedPlatform,
      platformAccountId: ch.platformAccountId,
      accessToken: ch.accessToken ? decrypt(ch.accessToken) : null,
      refreshToken: ch.refreshToken ? decrypt(ch.refreshToken) : null,
      accountName: ch.accountName,
      username: ch.username || null,
      profilePictureUrl: ch.profilePictureUrl || null,
      metadata: (ch.metadata as Record<string, any>) || null,
    };
  }

  /**
   * Update channel's last posted timestamp (internal use)
   */
  async updateLastPostedAt(channelId: number): Promise<void> {
    await db
      .update(socialMediaChannels)
      .set({
        lastPostedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(socialMediaChannels.id, channelId));
  }

  /**
   * Update channel tokens (internal use for token refresh)
   */
  async updateChannelTokens(
    channelId: number,
    accessToken: string,
    refreshToken?: string,
  ): Promise<void> {
    const updateData: Partial<typeof socialMediaChannels.$inferInsert> = {
      accessToken: encrypt(accessToken),
      updatedAt: new Date(),
    };

    if (refreshToken) {
      updateData.refreshToken = encrypt(refreshToken);
    }

    // Never onto a disconnected row: its tokens are cleared on purpose.
    await db
      .update(socialMediaChannels)
      .set(updateData)
      .where(and(eq(socialMediaChannels.id, channelId), liveChannel()));
  }

  /**
   * Update a channel
   */
  async updateChannel(
    channelId: number,
    workspaceId: string,
    dto: UpdateChannelDto,
  ): Promise<ChannelResponseDto> {
    const existing = await this.getChannelById(channelId, workspaceId);

    const updateData: Partial<typeof socialMediaChannels.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (dto.accountName !== undefined) updateData.accountName = dto.accountName;
    if (dto.username !== undefined) updateData.username = dto.username;
    if (dto.profilePictureUrl !== undefined)
      updateData.profilePictureUrl = dto.profilePictureUrl;
    if (dto.displayOrder !== undefined)
      updateData.displayOrder = dto.displayOrder;
    if (dto.timezone !== undefined) updateData.timezone = dto.timezone;
    if (dto.color !== undefined) updateData.color = dto.color;
    if (dto.metadata !== undefined) {
      // Server-owned keys are dropped, whatever the caller's role (see
      // CLIENT_CHANNEL_METADATA_KEYS). Server writes go through
      // mergeServerMetadata.
      const allowed = clientChannelMetadata(dto.metadata);
      const ignored =
        Object.keys(dto.metadata).length - Object.keys(allowed).length;
      if (ignored > 0) {
        this.logger.warn(
          `Channel ${channelId}: ignored ${ignored} client metadata key(s)`,
        );
      }
      if (Object.keys(allowed).length > 0) {
        updateData.metadata = { ...existing.metadata, ...allowed };
      }
    }

    const updated = await db
      .update(socialMediaChannels)
      .set(updateData)
      .where(eq(socialMediaChannels.id, channelId))
      .returning();

    this.logger.log(`Updated channel ${channelId}`);

    return this.presentOne(updated[0]);
  }

  /**
   * Merge keys the SERVER owns into a channel's metadata - a connect flow's
   * later leg, such as X's OAuth 1.0a tokens. Not reachable from a request
   * body: the client route goes through updateChannel, which drops them.
   */
  async mergeServerMetadata(
    channelId: number,
    workspaceId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const existing = await this.getChannelById(channelId, workspaceId);
    await db
      .update(socialMediaChannels)
      .set({
        metadata: { ...existing.metadata, ...patch },
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(socialMediaChannels.id, channelId),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      );
  }

  /**
   * Delete a channel
   */
  /**
   * Force-reset a channel to 'connected' without OAuth. For cases where
   * the analytics layer wrongly marked a working channel as expired.
   * The next sync attempt will re-flip if the token is actually bad.
   */
  async forceMarkConnected(
    channelId: number,
    workspaceId: string,
  ): Promise<{ success: true; channelId: number }> {
    const [row] = await db
      .select({ id: socialMediaChannels.id })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.id, channelId),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    if (!row) throw new NotFoundException('Channel not found');

    // A disconnected channel comes back through the undo or a reconnect,
    // never by a status reset.
    const reset = await db
      .update(socialMediaChannels)
      .set({ connectionStatus: 'connected', lastError: null })
      .where(and(eq(socialMediaChannels.id, channelId), liveChannel()))
      .returning({ id: socialMediaChannels.id });
    if (reset.length === 0) {
      throw new ConflictException(
        'This channel is disconnected. Reconnect it.',
      );
    }

    await db
      .update(channelSyncState)
      .set({ consecutiveFailures: 0 })
      .where(eq(channelSyncState.channelId, channelId));

    return { success: true, channelId };
  }

  async deleteChannel(
    channelId: number,
    workspaceId: string,
    opts: {
      /**
       * Finalize of a must-delete disconnect: delete only while the row is
       * still that disconnect. A row revived meanwhile is left alone (and
       * its new grant is never revoked).
       */
      onlyIfDisconnectedAt?: Date;
    } = {},
  ): Promise<void> {
    const channel = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.id, channelId),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    if (channel.length === 0) {
      throw new NotFoundException('Channel not found');
    }

    // A soft-disconnected row already stopped syncing and gave its slot back.
    const wasDisconnected = isDisconnected(channel[0]);
    const expected = opts.onlyIfDisconnectedAt;
    if (
      expected &&
      (!wasDisconnected ||
        !channel[0].disconnectedAt ||
        new Date(channel[0].disconnectedAt).getTime() !==
          new Date(expected).getTime())
    ) {
      this.logger.warn(
        `Delete of channel ${channelId} skipped: it is no longer the disconnect being finalized`,
      );
      return;
    }

    // Cancel pending snapshot jobs and null out next-sync window before deletion
    if (!wasDisconnected) {
      await this.syncLifecycle.onChannelDisconnected(channelId);
    }

    // Revoke the Google grant BEFORE deleting the row — afterwards we no longer
    // have the token. Best-effort by design: a revoke failure must not stop the
    // user disconnecting, and the data deletion below happens regardless. A
    // finalized disconnect has no token left (the finalize job revoked it).
    if (GOOGLE_PLATFORMS.includes(channel[0].platform)) {
      try {
        // A disconnected row's access token has usually expired: revoke with
        // its refresh token, which takes the grant itself.
        const accessToken = wasDisconnected
          ? (this.readStoredRevokeToken(channel[0]) ??
            this.readStoredAccessToken(channel[0]))
          : await this.getAccessToken(channelId, workspaceId);
        if (accessToken) {
          await this.googleRevoke.revokeIfLastGoogleChannel(
            channelId,
            workspaceId,
            channel[0].platform,
            accessToken,
          );
        }
      } catch (err) {
        this.logger.warn(
          `Could not revoke Google grant for channel ${channelId}: ${(err as Error).message}`,
        );
      }
    }

    await db.transaction(async (tx) => {
      // Lock the row under the same guard first: a finalize that lost the
      // race to a reconnect must neither delete nor move anything.
      const target = await tx
        .select({ id: socialMediaChannels.id })
        .from(socialMediaChannels)
        .where(
          expected
            ? and(
                eq(socialMediaChannels.id, channelId),
                eq(socialMediaChannels.connectionStatus, 'disconnected'),
                eq(socialMediaChannels.disconnectedAt, expected),
              )
            : eq(socialMediaChannels.id, channelId),
        )
        .for('update');
      if (target.length === 0) return;
      // A WABA's template rows live on its lowest channel and cascade with
      // it: move them to the WABA's next number first, in this transaction.
      await rehomeWhatsAppTemplates(tx, channelId);
      await tx
        .delete(socialMediaChannels)
        .where(eq(socialMediaChannels.id, channelId));
    });

    // Only billable channels moved the counter up, so only they move it down
    // - and a disconnected one already did.
    if (
      !wasDisconnected &&
      isBillablePlatform(channel[0].platform as SupportedPlatform)
    ) {
      await this.releaseSlot(workspaceId, channelId);
    }

    this.logger.log(
      `Deleted ${channel[0].platform} channel ${channelId} from workspace ${workspaceId}`,
    );
  }

  /**
   * A billable channel stopped holding a slot (deleted, or soft-disconnected):
   * the usage counter goes down and a plan-locked channel may take the slot.
   */
  async releaseSlot(workspaceId: string, channelId: number): Promise<void> {
    await this.decrementChannelCount(workspaceId);
    await this.releaseFreedSlot(workspaceId, channelId);
  }

  /**
   * The token that revokes a disconnected channel's Google grant: the
   * refresh token when one is stored (it revokes the grant whatever the
   * access token's age), else null. Never refreshes.
   */
  readStoredRevokeToken(channel: {
    refreshToken: string | null;
  }): string | null {
    if (!channel.refreshToken) return null;
    try {
      return decrypt(channel.refreshToken);
    } catch {
      return null;
    }
  }

  /**
   * The stored access token, decrypted, whatever the channel's state - for
   * teardown of a disconnected channel (webhook delete, grant revoke), which
   * `getAccessToken` refuses. Null once the finalize job cleared it. Never
   * refreshes.
   */
  readStoredAccessToken(channel: {
    accessToken: string | null;
  }): string | null {
    if (!channel.accessToken) return null;
    try {
      return decrypt(channel.accessToken);
    } catch {
      return null;
    }
  }

  /**
   * A billable channel was disconnected, so its slot is free: a channel the
   * plan locked comes back into it (Buffer and Later free the slot the same
   * way). Best-effort - the disconnect has already happened, and the nightly
   * sweep releases anything this misses.
   */
  private async releaseFreedSlot(
    workspaceId: string,
    channelId: number,
  ): Promise<void> {
    try {
      const ownerId = await this.accountChannels.ownerOf(workspaceId);
      await this.accountChannels.releaseFreedSlots(ownerId);
    } catch (error) {
      this.logger.warn(
        `Releasing a locked channel after disconnecting ${channelId} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Reorder channels
   */
  async reorderChannels(
    workspaceId: string,
    channelIds: number[],
  ): Promise<void> {
    for (let i = 0; i < channelIds.length; i++) {
      await db
        .update(socialMediaChannels)
        .set({ displayOrder: i + 1, updatedAt: new Date() })
        .where(
          and(
            eq(socialMediaChannels.id, channelIds[i]),
            eq(socialMediaChannels.workspaceId, workspaceId),
          ),
        );
    }

    this.logger.log(`Reordered channels for workspace ${workspaceId}`);
  }

  // ==========================================================================
  // Token Management
  // ==========================================================================

  /**
   * Update tokens for a channel (after refresh)
   */
  async updateTokens(
    channelId: number,
    workspaceId: string,
    dto: UpdateTokensDto,
  ): Promise<void> {
    const channel = await this.getChannelById(channelId, workspaceId);

    const oldExpiresAt = channel.tokenExpiresAt;

    // Build update data, conditionally adding optional fields to avoid Drizzle null errors
    const updateData: any = {
      accessToken: encrypt(dto.accessToken),
      tokenScope: dto.tokenScope,
      connectionStatus: 'connected',
      consecutiveErrors: 0,
      updatedAt: new Date(),
    };
    if (dto.refreshToken) updateData.refreshToken = encrypt(dto.refreshToken);
    if (dto.tokenExpiresAt)
      updateData.tokenExpiresAt = new Date(dto.tokenExpiresAt);

    // Never onto a disconnected row: a late refresh must not revive it.
    await db
      .update(socialMediaChannels)
      .set(updateData)
      .where(and(eq(socialMediaChannels.id, channelId), liveChannel()));

    // Log the refresh - build data conditionally
    const refreshLogData: any = {
      channelId,
      status: 'success',
    };
    if (oldExpiresAt) refreshLogData.oldExpiresAt = oldExpiresAt;
    if (dto.tokenExpiresAt)
      refreshLogData.newExpiresAt = new Date(dto.tokenExpiresAt);
    await db
      .insert(tokenRefreshLogs)
      .values(refreshLogData as NewTokenRefreshLog);

    this.logger.log(`Updated tokens for channel ${channelId}`);
  }

  /**
   * Get decrypted access token for a channel (with automatic refresh)
   */
  async getAccessToken(
    channelId: number,
    workspaceId: string,
  ): Promise<string> {
    const channel = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.id, channelId),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    if (channel.length === 0) {
      throw new NotFoundException('Channel not found');
    }

    const channelData = channel[0];

    // A disconnected channel is history: nothing may use its tokens (they
    // are kept only so the disconnect can be undone, then cleared).
    if (isDisconnected(channelData)) {
      throw new ForbiddenException(
        `"${channelData.accountName}" is disconnected. Reconnect it to use it again.`,
      );
    }

    // A channel locked by a downgrade keeps its tokens and history — it is not
    // disconnected — but it must not publish. Every publish path needs a token,
    // so this is the one place that guarantees the plan ceiling is honoured
    // whichever composer the post came from.
    if (channelData.isActive === false) {
      throw new ForbiddenException(
        `"${channelData.accountName}" is locked by your current plan. ` +
          'Upgrade or free up a channel slot to use it again.',
      );
    }

    const platform = channelData.platform as SupportedPlatform;
    const platformConfig = PLATFORM_CONFIG[platform];

    // Bluesky has its own session-refresh flow (com.atproto.server.refreshSession,
    // NOT OAuth2). Its accessJwt lives ~2h; we never track tokenExpiresAt for it
    // so the OAuth-style refresh below would never fire. Handle inline.
    if (platform === 'bluesky') {
      return this.getBlueskyAccessToken(channelData);
    }

    // Instagram (Business Login) and Threads carry a 60-day token with NO
    // refresh token, so the OAuth2 path below can never fire for them:
    // it requires both `refreshToken` and `supportsRefreshToken`, and they
    // have neither. Renewing is a different call — hand the live token back
    // to Meta for a fresh 60 days — handled inline here for the same reason
    // Bluesky is: otherwise publishing uses a token nobody can renew.
    //
    // The daily `LongLivedTokenScheduler` is what normally keeps these fresh.
    // This is the backstop for a channel that was missed (added since the
    // last run, or the cron was down), and it only acts when the token is
    // close enough to expiry to matter.
    if (isLongLivedPlatform(platform)) {
      return this.getLongLivedAccessToken(channelId, channelData);
    }

    // Check if token is expired or about to expire
    const now = new Date();
    const bufferTime = new Date(now.getTime() + this.TOKEN_REFRESH_BUFFER_MS);
    const isExpired =
      channelData.tokenExpiresAt && channelData.tokenExpiresAt < now;
    const isAboutToExpire =
      channelData.tokenExpiresAt && channelData.tokenExpiresAt < bufferTime;

    // If token is expired or about to expire, try to refresh it
    if (
      (isExpired || isAboutToExpire) &&
      channelData.refreshToken &&
      platformConfig?.supportsRefreshToken
    ) {
      this.logger.log(
        `Token for channel ${channelId} (${platform}) is ${isExpired ? 'expired' : 'about to expire'}, attempting refresh...`,
      );

      try {
        const refreshToken = decrypt(channelData.refreshToken);
        const refreshedTokens = await this.oauthService.refreshAccessToken(
          platform,
          refreshToken,
        );

        // Calculate new expiration time
        const newExpiresAt = refreshedTokens.expiresIn
          ? new Date(Date.now() + refreshedTokens.expiresIn * 1000)
          : null;

        // Update the channel with new tokens
        // Use conditional SQL to handle null timestamp properly
        const newRefreshToken = refreshedTokens.refreshToken
          ? encrypt(refreshedTokens.refreshToken)
          : channelData.refreshToken;
        // A refresh that hands back a refresh token restarts its TTL, the
        // same as TokenRefreshProcessor does. Without this the Channels page
        // and /expiring count the TTL from the original connect and warn
        // about a grant that was renewed long ago.
        const issuedAtSql = refreshedTokens.refreshToken
          ? sql`now()`
          : sql`refresh_token_issued_at`;

        if (newExpiresAt) {
          await db.execute(sql`
            UPDATE social_media_channels
            SET
              access_token = ${encrypt(refreshedTokens.accessToken)},
              refresh_token = ${newRefreshToken},
              refresh_token_issued_at = ${issuedAtSql},
              token_expires_at = ${newExpiresAt},
              connection_status = 'connected',
              last_error = NULL,
              last_error_at = NULL,
              consecutive_errors = 0,
              updated_at = ${new Date()}
            WHERE id = ${channelId}
          `);
        } else {
          await db.execute(sql`
            UPDATE social_media_channels
            SET
              access_token = ${encrypt(refreshedTokens.accessToken)},
              refresh_token = ${newRefreshToken},
              refresh_token_issued_at = ${issuedAtSql},
              token_expires_at = NULL,
              connection_status = 'connected',
              last_error = NULL,
              last_error_at = NULL,
              consecutive_errors = 0,
              updated_at = ${new Date()}
            WHERE id = ${channelId}
          `);
        }

        // Log the successful refresh
        // Build refresh log data conditionally to avoid Drizzle timestamp null errors
        const refreshLogData: any = {
          channelId,
          status: 'success',
        };
        if (channelData.tokenExpiresAt) {
          refreshLogData.oldExpiresAt = channelData.tokenExpiresAt;
        }
        if (newExpiresAt) {
          refreshLogData.newExpiresAt = newExpiresAt;
        }
        await db
          .insert(tokenRefreshLogs)
          .values(refreshLogData as NewTokenRefreshLog);

        this.logger.log(
          `Successfully refreshed token for channel ${channelId} (${platform})`,
        );

        return refreshedTokens.accessToken;
      } catch (error) {
        this.logger.error(
          `Failed to refresh token for channel ${channelId}: ${error}`,
        );

        // Log the failed refresh - build conditionally to avoid null timestamps
        const failedRefreshLogData: any = {
          channelId,
          status: 'failed',
          errorMessage: error instanceof Error ? error.message : String(error),
        };
        if (channelData.tokenExpiresAt) {
          failedRefreshLogData.oldExpiresAt = channelData.tokenExpiresAt;
        }
        await db
          .insert(tokenRefreshLogs)
          .values(failedRefreshLogData as NewTokenRefreshLog);

        // Expired, but the platform did not decide (network, 5xx, 429): the
        // refresh token still works and the next call or cron run refreshes
        // it. This call fails; the channel is NOT marked expired, which would
        // ask the user to reconnect a healthy channel.
        if (isExpired && isTransientRefreshFailure(error)) {
          throw new BadRequestException(
            `Could not refresh the ${platform} access token right now: the platform did not answer. Try again shortly.`,
          );
        }

        // If token is expired (not just about to expire), throw error
        if (isExpired) {
          // Mark channel as expired
          await this.health.markExpired(channelId, {
            lastError: 'Token refresh failed',
            lastErrorAt: new Date(),
            consecutiveErrors: (channelData.consecutiveErrors || 0) + 1,
            updatedAt: new Date(),
          });

          throw new BadRequestException(
            `Access token has expired and refresh failed. Please reconnect the ${platform} channel.`,
          );
        }
        // If just about to expire, return current token and let it work until actual expiration
      }
    } else if (isExpired) {
      // Token is expired but no refresh token available or platform doesn't support refresh
      throw new BadRequestException(
        `Access token has expired. Please reconnect the ${platform} channel.`,
      );
    }

    return decrypt(channelData.accessToken);
  }

  /**
   * The publish-time backstop for Instagram and Threads.
   *
   * Their 60-day token has no refresh token, so it is RENEWED: handed back to
   * Meta for a fresh 60 days. `LongLivedTokenScheduler` does this daily; this
   * catches a channel that run missed and is now close to expiry.
   *
   * The renewal is a plain GET rather than a call into `InstagramService` /
   * `ThreadsService`, to avoid adding two more `forwardRef` cycles to this
   * constructor for two one-line requests. The grant types and hosts are the
   * same ones those services use, and both were verified against the live
   * endpoints.
   *
   * Never throws for a renewal failure: the stored token is still valid (the
   * renewal window opens days before expiry), so publishing must proceed with
   * it rather than fail because a refresh attempt did.
   */
  private async getLongLivedAccessToken(
    channelId: number,
    channelData: typeof socialMediaChannels.$inferSelect,
  ): Promise<string> {
    const current = decrypt(channelData.accessToken);

    const decision = shouldRenew({
      platform: channelData.platform,
      tokenExpiresAt: channelData.tokenExpiresAt,
    });

    if (!decision.renew) {
      // `already-expired` included: Meta refuses to renew a lapsed token, so
      // there is nothing to do here. The call that follows will fail with the
      // platform's own error, which is the truthful one to surface.
      return current;
    }

    try {
      const url =
        channelData.platform === 'instagram'
          ? `https://graph.instagram.com/refresh_access_token` +
            `?grant_type=ig_refresh_token&access_token=${encodeURIComponent(current)}`
          : `https://graph.threads.net/refresh_access_token` +
            `?grant_type=th_refresh_token&access_token=${encodeURIComponent(current)}`;

      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(await response.text());
      }
      const data = (await response.json()) as {
        access_token?: string;
        expires_in?: number;
      };
      if (!data.access_token) {
        throw new Error('renewal returned no access_token');
      }

      const expiresAt = expiryFrom(data.expires_in);

      await db
        .update(socialMediaChannels)
        .set({
          accessToken: encrypt(data.access_token),
          tokenExpiresAt: expiresAt,
          connectionStatus: 'connected',
          lastError: null,
          updatedAt: new Date(),
        })
        .where(and(eq(socialMediaChannels.id, channelId), liveChannel()));

      this.logger.log(
        `Renewed ${channelData.platform} token at publish time: ` +
          `channelId=${channelId} new_expires_at=${expiresAt.toISOString()}`,
      );
      return data.access_token;
    } catch (err) {
      this.logger.warn(
        `Publish-time renewal failed for channel ${channelId} ` +
          `(${channelData.platform}): ${(err as Error)?.message}. ` +
          'Using the stored token, which has not expired yet.',
      );
      return current;
    }
  }

  /**
   * Bluesky-specific token resolution.
   *
   * Bluesky's `accessJwt` lives ~2h and is renewed with
   * `com.atproto.server.refreshSession`, not OAuth2, so the generic refresh
   * path above cannot handle it. Every inbox poll (30 s) and publish comes
   * through here, which keeps the STORED token fresh too, and that matters:
   * the profile snapshot reads the stored token as-is.
   *
   * Freshness comes from the JWT's own `exp` (`blueskyAccessJwtNeedsRefresh`),
   * never `updatedAt`: the inbox poll rewrites `updatedAt` every 30 s, so a
   * clock based on it never fired and the token died. `tokenExpiresAt` is
   * deliberately left null (see `lib/bluesky-session.ts`).
   *
   * Persists the new accessJwt and the rotated refreshJwt. A refresh failure
   * falls back to the existing token; a 400/401 marks the channel expired.
   */
  private async getBlueskyAccessToken(
    channelData: typeof socialMediaChannels.$inferSelect,
  ): Promise<string> {
    const current = decrypt(channelData.accessToken);
    if (!blueskyAccessJwtNeedsRefresh(current)) {
      return current;
    }

    if (!channelData.refreshToken) {
      this.logger.warn(
        `Bluesky channel ${channelData.id} has no refresh token — returning existing access token`,
      );
      return current;
    }

    this.logger.log(
      `Bluesky channel ${channelData.id}: access token expiring or unreadable, refreshing session`,
    );

    try {
      const refreshJwt = decrypt(channelData.refreshToken);
      const res = await fetch(
        'https://bsky.social/xrpc/com.atproto.server.refreshSession',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${refreshJwt}` },
        },
      );

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        this.logger.warn(
          `Bluesky refresh failed for channel ${channelData.id}: HTTP ${res.status} ${errText}`,
        );

        // Mark channel as expired so the UI surfaces a reconnect CTA. The
        // refreshJwt itself can expire if the App Password was revoked.
        if (res.status === 400 || res.status === 401) {
          await this.health.markExpired(channelData.id, {
            lastError: `Bluesky session refresh failed: ${errText}`,
            lastErrorAt: new Date(),
            updatedAt: new Date(),
          });
        }
        return current;
      }

      const data = (await res.json()) as {
        accessJwt?: string;
        refreshJwt?: string;
        did?: string;
        handle?: string;
      };

      if (!data.accessJwt) {
        this.logger.warn(
          `Bluesky refresh returned no accessJwt for channel ${channelData.id}`,
        );
        return current;
      }

      const newAccessToken = encrypt(data.accessJwt);
      const newRefreshToken = data.refreshJwt
        ? encrypt(data.refreshJwt)
        : channelData.refreshToken;

      await db
        .update(socialMediaChannels)
        .set({
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          connectionStatus: 'connected',
          lastError: null,
          lastErrorAt: null,
          consecutiveErrors: 0,
          updatedAt: new Date(),
        })
        .where(eq(socialMediaChannels.id, channelData.id));

      this.logger.log(
        `Bluesky channel ${channelData.id} session refreshed successfully`,
      );
      return data.accessJwt;
    } catch (err) {
      this.logger.error(
        `Bluesky refresh threw for channel ${channelData.id}: ${(err as Error).message}`,
      );
      return current;
    }
  }

  /**
   * Force refresh access token regardless of expiration status.
   * Useful when a 401 is received from the platform API.
   */
  async forceRefreshToken(
    channelId: number,
    workspaceId: string,
  ): Promise<string> {
    const channel = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.id, channelId),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    if (channel.length === 0) {
      throw new NotFoundException('Channel not found');
    }

    const channelData = channel[0];
    const platform = channelData.platform as SupportedPlatform;
    const platformConfig = PLATFORM_CONFIG[platform];

    if (!channelData.refreshToken || !platformConfig?.supportsRefreshToken) {
      throw new BadRequestException(
        `Cannot refresh token for ${platform}. Please reconnect the channel.`,
      );
    }

    this.logger.log(
      `Force refreshing token for channel ${channelId} (${platform})`,
    );

    const refreshToken = decrypt(channelData.refreshToken);
    const refreshedTokens = await this.oauthService.refreshAccessToken(
      platform,
      refreshToken,
    );

    const newExpiresAt = refreshedTokens.expiresIn
      ? new Date(Date.now() + refreshedTokens.expiresIn * 1000)
      : null;

    const newRefreshToken = refreshedTokens.refreshToken
      ? encrypt(refreshedTokens.refreshToken)
      : channelData.refreshToken;

    if (newExpiresAt) {
      await db.execute(sql`
        UPDATE social_media_channels
        SET
          access_token = ${encrypt(refreshedTokens.accessToken)},
          refresh_token = ${newRefreshToken},
          token_expires_at = ${newExpiresAt},
          connection_status = 'connected',
          last_error = NULL,
          last_error_at = NULL,
          consecutive_errors = 0,
          updated_at = ${new Date()}
        WHERE id = ${channelId}
      `);
    } else {
      await db.execute(sql`
        UPDATE social_media_channels
        SET
          access_token = ${encrypt(refreshedTokens.accessToken)},
          refresh_token = ${newRefreshToken},
          token_expires_at = NULL,
          connection_status = 'connected',
          last_error = NULL,
          last_error_at = NULL,
          consecutive_errors = 0,
          updated_at = ${new Date()}
        WHERE id = ${channelId}
      `);
    }

    this.logger.log(
      `Force refresh successful for channel ${channelId} (${platform})`,
    );

    return refreshedTokens.accessToken;
  }

  /**
   * Get decrypted refresh token for a channel
   */
  async getRefreshToken(
    channelId: number,
    workspaceId: string,
  ): Promise<string | null> {
    const channel = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.id, channelId),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    if (channel.length === 0) {
      throw new NotFoundException('Channel not found');
    }

    if (!channel[0].refreshToken) {
      return null;
    }

    return decrypt(channel[0].refreshToken);
  }

  /**
   * Mark a channel as having an error
   */
  async markChannelError(
    channelId: number,
    error: string,
    status: ConnectionStatus = 'error',
  ): Promise<void> {
    const channel = await db
      .select()
      .from(socialMediaChannels)
      .where(eq(socialMediaChannels.id, channelId))
      .limit(1);

    // A disconnected channel keeps its status: an error on it changes nothing.
    if (channel.length === 0 || isDisconnected(channel[0])) {
      return;
    }

    const consecutiveErrors = (channel[0].consecutiveErrors || 0) + 1;

    // If too many consecutive errors, mark as revoked
    const finalStatus = consecutiveErrors >= 5 ? 'revoked' : status;

    await db
      .update(socialMediaChannels)
      .set({
        connectionStatus: finalStatus,
        lastError: error,
        lastErrorAt: new Date(),
        consecutiveErrors,
        updatedAt: new Date(),
      })
      .where(and(eq(socialMediaChannels.id, channelId), liveChannel()));

    // Log the failure
    await db.insert(tokenRefreshLogs).values({
      channelId,
      status: 'failed',
      errorMessage: error,
    } as NewTokenRefreshLog);

    this.logger.warn(`Channel ${channelId} error: ${error}`);
  }

  // ==========================================================================
  // Channel Relationships
  // ==========================================================================

  /**
   * Create a relationship between channels
   */
  async createRelationship(
    parentChannelId: number,
    childChannelId: number,
    relationshipType: string,
    metadata?: Record<string, any>,
  ): Promise<void> {
    await db.insert(channelRelationships).values({
      parentChannelId,
      childChannelId,
      relationshipType,
      metadata: metadata || {},
    } as NewChannelRelationship);

    this.logger.log(
      `Created ${relationshipType} relationship: ${parentChannelId} -> ${childChannelId}`,
    );
  }

  /**
   * Get child channels for a parent channel
   */
  async getChildChannels(
    parentChannelId: number,
  ): Promise<ChannelResponseDto[]> {
    const relationships = await db
      .select()
      .from(channelRelationships)
      .where(eq(channelRelationships.parentChannelId, parentChannelId));

    const childIds = relationships.map((r) => r.childChannelId);

    if (childIds.length === 0) {
      return [];
    }

    const children = await db
      .select()
      .from(socialMediaChannels)
      .where(sql`${socialMediaChannels.id} IN ${childIds}`);

    return this.presentAll(children);
  }

  // ==========================================================================
  // Statistics
  // ==========================================================================

  /**
   * Get channel statistics for a workspace
   */
  async getChannelStats(workspaceId: string): Promise<ChannelStatsResponseDto> {
    const channels = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(eq(socialMediaChannels.workspaceId, workspaceId), liveChannel()),
      );

    const stats: ChannelStatsResponseDto = {
      totalChannels: channels.length,
      activeChannels: channels.filter(
        (ch) => ch.isActive && ch.connectionStatus === 'connected',
      ).length,
      expiredChannels: channels.filter(
        (ch) => ch.connectionStatus === 'expired',
      ).length,
      errorChannels: channels.filter(
        (ch) =>
          ch.connectionStatus === 'error' || ch.connectionStatus === 'revoked',
      ).length,
      byPlatform: {},
    };

    // Count by platform
    for (const ch of channels) {
      stats.byPlatform[ch.platform] = (stats.byPlatform[ch.platform] || 0) + 1;
    }

    return stats;
  }

  /**
   * A workspace's channels whose access token OR refresh token runs out
   * within `daysUntilExpiry` days (see `isExpiringWithin`). The refresh-token
   * half needs the platform's TTL, which lives in code (env-overridable), so
   * SQL narrows to candidates and the rule itself runs here. Plan-locked
   * channels are left out, as before.
   */
  async getExpiringChannels(
    workspaceId: string,
    daysUntilExpiry: number = 7,
  ): Promise<ChannelResponseDto[]> {
    const days =
      Number.isFinite(daysUntilExpiry) && daysUntilExpiry > 0
        ? daysUntilExpiry
        : 7;
    const now = new Date();
    const windowEnd = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

    const candidates = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.workspaceId, workspaceId),
          eq(socialMediaChannels.isActive, true),
          liveChannel(),
          sql`(
            (${socialMediaChannels.tokenExpiresAt} > ${now}
              AND ${socialMediaChannels.tokenExpiresAt} <= ${windowEnd})
            OR (${socialMediaChannels.refreshToken} IS NOT NULL
              AND ${socialMediaChannels.refreshTokenIssuedAt} IS NOT NULL)
          )`,
        ),
      )
      .orderBy(asc(socialMediaChannels.displayOrder));

    return this.presentAll(
      candidates.filter((ch) => isExpiringWithin(ch, days, now)),
    );
  }

  // ==========================================================================
  // Billing Integration
  // ==========================================================================

  /**
   * Increment channel count in workspace usage
   */
  private async incrementChannelCount(
    workspaceId: string,
    executor: Pick<typeof db, 'update'> = db,
  ): Promise<void> {
    await executor
      .update(workspaceUsage)
      .set({
        channelsCount: sql`${workspaceUsage.channelsCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(workspaceUsage.workspaceId, workspaceId));
  }

  /**
   * Decrement channel count in workspace usage
   */
  private async decrementChannelCount(workspaceId: string): Promise<void> {
    await db
      .update(workspaceUsage)
      .set({
        channelsCount: sql`GREATEST(${workspaceUsage.channelsCount} - 1, 0)`,
        updatedAt: new Date(),
      })
      .where(eq(workspaceUsage.workspaceId, workspaceId));
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  /**
   * Convert database model to response DTO (strips sensitive data)
   */
  /** Rows to DTOs, with one `users` query for every connectedBy/pausedBy. */
  private async presentAll(
    rows: (typeof socialMediaChannels.$inferSelect)[],
  ): Promise<ChannelResponseDto[]> {
    const people = await loadPeople(
      db,
      rows.flatMap((r) => [r.connectedByUserId, r.pausedByUserId]),
    );
    return rows.map((r) => this.toResponseDto(r, people));
  }

  private async presentOne(
    row: typeof socialMediaChannels.$inferSelect,
  ): Promise<ChannelResponseDto> {
    const [dto] = await this.presentAll([row]);
    return dto;
  }

  private toResponseDto(
    channel: typeof socialMediaChannels.$inferSelect,
    people: Map<string, PersonRef>,
  ): ChannelResponseDto {
    return toChannelResponse(channel, people);
  }

  // ==========================================================================
  // OAuth State Management
  // ==========================================================================

  /**
   * Create an OAuth state for CSRF protection and token storage
   */
  async createOAuthState(
    workspaceId: string,
    userId: string,
    platform: string,
    stateToken: string,
    redirectUrl?: string,
    codeVerifier?: string,
    additionalData?: Record<string, any>,
  ): Promise<void> {
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 15); // 15 minutes expiry

    await db.insert(oauthStates).values({
      workspaceId,
      userId,
      platform,
      stateToken,
      redirectUrl,
      codeVerifier,
      additionalData,
      expiresAt,
    });
  }

  /**
   * Get OAuth state by state token
   */
  async getOAuthStateByToken(stateToken: string) {
    const [state] = await db
      .select()
      .from(oauthStates)
      .where(
        and(
          eq(oauthStates.stateToken, stateToken),
          sql`${oauthStates.expiresAt} > NOW()`,
          sql`${oauthStates.usedAt} IS NULL`,
        ),
      )
      .limit(1);

    return state || null;
  }

  /**
   * Mark OAuth state as used
   */
  async markOAuthStateUsed(stateToken: string): Promise<void> {
    await db
      .update(oauthStates)
      .set({ usedAt: new Date() })
      .where(eq(oauthStates.stateToken, stateToken));
  }
}
