import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import type { CallerRole } from '../../workspace-members/caller-role';
import { assertMayRemoveFromPlan } from '../lib/others-post';
import {
  eq,
  and,
  desc,
  inArray,
  isNotNull,
  ne,
  or,
  sql,
  gte,
  lte,
} from 'drizzle-orm';
import { VERSION_ACTION } from '../composer/lib/draft-versions';
import { db } from '../../drizzle/db';
import {
  listWorkspacePosts,
  type WorkspacePostsOptions,
} from '../lib/workspace-posts.query';
import { derivePostStatus, publishedTargetState } from '../lib/post-status';
import { assertNotInPast, refusal } from '../lib/refusal';
import {
  assertApprovedFor,
  assertPolicyAllowsDirectSend,
  canonicalJson,
  carryApproval,
  contentFingerprint,
  effectiveMetadata,
  readApproval,
  withoutApproval,
  type ApprovableContent,
} from '../lib/draft-approval';
import {
  ApprovalPolicyService,
  lazyAuthorPolicy,
  storedApprovalMetadata,
  type AuthorPolicy,
} from '../composer/services/approval-policy.service';
import { calendarRangeWhere, occurredAtSql } from '../lib/post-status.sql';
import {
  posts,
  postHistory,
  PostStatus,
  MediaItem,
  PostTarget,
  PlatformContent,
} from '../../drizzle/schema/posts.schema';
import {
  socialMediaChannels,
  SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import { ChannelService } from '../../channels/services/channel.service';
import { PublisherFactory } from '../publishers/publisher.factory';
import {
  PartialPublishError,
  PublishResult,
} from '../publishers/base.publisher';
import { QUEUES } from '../../queue/queue.module';
import { RateLimiterService } from '../../queue/rate-limiter.service';
import { AdapterRegistryService } from '../../channels/analytics/services/adapter-registry.service';
import type { AgeBucket } from '../../channels/analytics/types/platform-capabilities.types';
import { AnalyticsEventEmitter } from '../../realtime/analytics-event-emitter.service';
import { CalendarPushSyncService } from '../../calendar-sync/services/calendar-push-sync.service';
import { CampaignStatusSyncListener } from '../../campaigns/campaign-status-sync.listener';
import { PostQueueService } from '../../billing/services/post-queue.service';
import { PostReminderService } from './post-reminder.service';
import { StrandedPostSweeperService } from './stranded-post-sweeper.service';
import { PublishFailureNotifier } from './publish-failure-notifier.service';
import { withSharedThumbnail } from '../lib/shared-thumbnail';
import { sharedMetadataFor } from '../lib/publish-metadata';
import { warningsField } from '../lib/publish-warnings';
import {
  isReminderTarget,
  reminderContent,
  REMINDER_TARGET_STATUS,
} from '../lib/reminder';
import { channelContent } from '../lib/channel-content';
import {
  enqueueHeldPost,
  holdRateLimited,
  holdTarget,
  holdingReasonOf,
  isHeld,
  isMissedRelease,
  publishRefusalFor,
  reattemptTarget,
  releaseTarget,
  soonestRetry,
  HELD_REASON,
  HELD_REASON_RATE_LIMITED,
  HELD_REASON_TRANSIENT,
  isSelfReleasing,
  holdTransient,
  TRANSIENT_RETRY_DELAY_MS,
  RATE_LIMIT_MIN_DELAY_MS,
  MISSED_HELD_MESSAGE,
  PUBLISH_LATE_GRACE_MS,
  type HeldReason,
  type HoldingChannel,
} from '../lib/held-targets';
import { syncHeldDripPost } from '../../drips/lib/held-drip-sync';
import type {
  PostStatusChangedPayload,
  PostStatusChangedTarget,
  PublishTrigger,
} from '../../realtime/types/analytics-events.types';
import {
  ClassifiedPublishError,
  classifyPublishError,
} from '../composer/services/composer-error-mapper.service';
import { REMINDER_FAILURE_PREFIX } from '../lib/post-failure';
import { livePosts, liveWorkspacePosts } from '../soft-delete/soft-delete';

export interface CreatePostDto {
  content?: string;
  mediaItems?: MediaItem[];
  targetChannelIds: string[];
  scheduledAt?: Date;
  platformContent?: Partial<Record<SupportedPlatform, PlatformContent>>;
  metadata?: Record<string, any>;
}

export interface UpdatePostDto {
  content?: string;
  mediaItems?: MediaItem[];
  targetChannelIds?: string[];
  scheduledAt?: Date | null;
  platformContent?: Partial<Record<SupportedPlatform, PlatformContent>>;
  metadata?: Record<string, any>;
}

@Injectable()
export class PostService {
  private readonly logger = new Logger(PostService.name);

  constructor(
    private readonly channelService: ChannelService,
    private readonly publisherFactory: PublisherFactory,
    private readonly rateLimiterService: RateLimiterService,
    @InjectQueue(QUEUES.POST_PUBLISHING)
    private readonly publishingQueue: Queue,
    @InjectQueue(QUEUES.CHANNEL_SNAPSHOTS)
    private readonly snapshotQueue: Queue,
    private readonly adapters: AdapterRegistryService,
    private readonly realtimeEmitter: AnalyticsEventEmitter,
    private readonly calendarPushSync: CalendarPushSyncService,
    private readonly campaignStatusSync: CampaignStatusSyncListener,
    private readonly postQueue: PostQueueService,
    private readonly reminders: PostReminderService,
    private readonly failureNotifier: PublishFailureNotifier,
    // Appended deliberately: several specs construct this service with
    // positional arguments, so inserting a parameter mid-list silently
    // shifts every one after it.
    private readonly sweeper: StrandedPostSweeperService,
    // Not @Optional: PostsModule provides it. Optional in the type only so the
    // many unit specs that build PostService positionally need not pass it.
    private readonly approvalPolicy?: ApprovalPolicyService,
  ) {}

  /**
   * This person's approval policy, read at most once per call and only when
   * a check needs it: `covers` (must a post carry a request) and `policy`
   * (under `none` stored approval data is inert, see effectiveMetadata).
   */
  private authorPolicy(
    workspaceId: string,
    userId: string,
  ): () => Promise<AuthorPolicy> {
    return lazyAuthorPolicy(this.approvalPolicy, workspaceId, userId);
  }

  /**
   * Fire-and-forget app→calendar push for a post. Never blocks or fails the
   * originating post operation — calendar sync is best-effort and self-heals
   * via backfill/reconcile. Errors are logged inside the push service.
   */
  private syncCalendarForPost(postId: string): void {
    void this.calendarPushSync.syncPost(postId).catch((error) => {
      this.logger.warn(
        `Calendar sync failed for post ${postId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private serializeTargetsForEvent(
    targets: PostTarget[],
  ): PostStatusChangedTarget[] {
    return (targets || []).map((t) => ({
      channelId: t.channelId,
      platform: t.platform,
      status: t.status,
      platformPostId: t.platformPostId,
      platformPostUrl: t.platformPostUrl,
      publishedAt: t.publishedAt,
      errorMessage: t.errorMessage,
      errorCode: t.errorCode,
    }));
  }

  private emitPostStatusChanged(args: {
    workspaceId: string;
    postId: string;
    previousStatus: PostStatus;
    status: PostStatus;
    targets: PostTarget[];
    publishedAt: Date | null;
    lastError: string | null;
    triggeredBy: 'user' | 'scheduler';
    triggeredByUserId: string | null;
    /** The post's author: who hears about a publish nobody pressed. */
    authorId: string | null;
    trigger: PublishTrigger;
    /** Only on the outcome of a run: the targets that run attempted. */
    attemptedChannelIds?: string[];
  }): void {
    const payload: PostStatusChangedPayload = {
      workspaceId: args.workspaceId,
      postId: args.postId,
      previousStatus: args.previousStatus,
      status: args.status,
      targets: this.serializeTargetsForEvent(args.targets),
      publishedAt: args.publishedAt ? args.publishedAt.toISOString() : null,
      lastError: args.lastError,
      updatedAt: new Date().toISOString(),
      triggeredBy: args.triggeredBy,
      triggeredByUserId: args.triggeredByUserId,
      authorId: args.authorId,
      trigger: args.trigger,
      ...(args.attemptedChannelIds
        ? { attemptedChannelIds: args.attemptedChannelIds }
        : {}),
    };
    this.realtimeEmitter.emit(args.workspaceId, 'post.status.changed', payload);
  }

  /**
   * Create a new post (draft or scheduled)
   */
  async createPost(
    workspaceId: string,
    userId: string,
    dto: CreatePostDto,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept so callers need no change; nothing branches on the role now
    role?: CallerRole,
  ): Promise<typeof posts.$inferSelect> {
    // Validate channels belong to workspace
    const channelList = await this.validateChannels(
      workspaceId,
      dto.targetChannelIds,
    );

    // Build targets (convert channel.id to string for JSONB storage)
    const targets: PostTarget[] = channelList.map((channel) => ({
      channelId: String(channel.id),
      platform: channel.platform as SupportedPlatform,
      status: 'draft' as PostStatus,
    }));

    // Determine initial status
    const status: PostStatus = dto.scheduledAt ? 'scheduled' : 'draft';

    // Queue ceiling is per channel: a post targeting three channels takes one
    // slot on each. Checked before the insert so nothing is written on refusal.
    if (dto.scheduledAt) {
      // Refused before anything is written. The job-scheduling backstop
      // below only clamps a past delay to 0, so it would still publish a
      // past-dated post immediately, after the insert.
      assertNotInPast(dto.scheduledAt);
      // The workspace approval policy: a new post never carries an approval
      // (the insert strips any a client sends), so a covered author cannot
      // create one already scheduled.
      assertPolicyAllowsDirectSend(
        (await this.authorPolicy(workspaceId, userId)()).covers,
        undefined,
      );
      await this.postQueue.enforceQueueLimit(
        workspaceId,
        channelList.map((channel) => String(channel.id)),
      );
    }

    // The post and the record of its creation commit together.
    //
    // They were two statements on the pool: a crash or a connection drop
    // between them left a post whose `post_history` had no `created` row. That
    // matters beyond tidiness - the stranded-post sweeper reconstructs what
    // actually happened to a post FROM `post_history`, so a post with a
    // missing history is a post it can reason about incorrectly.
    //
    // The queue is deliberately NOT in here. BullMQ writes to Redis, which no
    // Postgres transaction can roll back, so enqueueing inside would risk a
    // job for a post that never committed - the worse failure, since the job
    // would fire and find nothing. It is enqueued after the commit instead,
    // and the reconciler re-arms a post whose job never made it.
    const post = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(posts)
        .values({
          workspaceId,
          createdById: userId,
          content: dto.content,
          mediaItems: dto.mediaItems || [],
          targets,
          status,
          scheduledAt: dto.scheduledAt,
          platformContent: dto.platformContent || {},
          // An approval is only ever asked for and granted through its own
          // routes; a client cannot hand one in.
          metadata: withoutApproval(dto.metadata) ?? {},
        })
        .returning();

      await this.recordHistory(
        row.id,
        'created',
        null,
        status,
        null,
        userId,
        undefined,
        tx,
      );

      return row;
    });

    // Schedule job if post is scheduled
    if (dto.scheduledAt) {
      const jobId = await this.schedulePublishJob(
        post.id,
        new Date(dto.scheduledAt),
      );
      // Return the updated post with jobId
      const [updatedPost] = await db
        .select()
        .from(posts)
        .where(and(eq(posts.id, post.id), livePosts()));

      this.logger.log(
        `Post ${post.id} created with status ${status}, jobId: ${jobId}`,
      );

      // Push the newly scheduled post to any connected calendars.
      this.syncCalendarForPost(post.id);
      return updatedPost;
    }

    this.logger.log(`Post ${post.id} created with status ${status}`);
    return post;
  }

  /**
   * Get a post by ID
   */
  /**
   * One post, or a 404.
   *
   * `liveWorkspacePosts()` matters here more than anywhere else: this is the
   * ONLY read `publishPost` performs to load the row, and the direct-publish
   * callers do not go through `PostPublishProcessor`, so its own guard is not
   * in their path. The drip processor calls `publishPost` straight
   * (`drips/processors/drip.processor.ts`), and a drip post in a soft-deleted
   * workspace published to the platform for real.
   *
   * So this is the chokepoint rather than one more guarded read: every caller
   * that publishes without the processor funnels through here. Guarding each
   * background read one at a time structurally cannot reach `src/campaigns` or
   * `src/drips`.
   *
   * Safe for the user-facing callers: they all pass a `workspaceId` the
   * request is already scoped to, and a deleted workspace is unreachable by
   * routing, so this can only ever reject a post nobody could have asked for.
   */
  async getPost(
    postId: string,
    workspaceId: string,
  ): Promise<typeof posts.$inferSelect> {
    const [post] = await db
      .select()
      .from(posts)
      .where(
        and(
          eq(posts.id, postId),
          eq(posts.workspaceId, workspaceId),
          livePosts(),
          liveWorkspacePosts(),
        ),
      );

    if (!post) {
      throw new NotFoundException('Post not found');
    }

    return post;
  }

  /**
   * Get all posts for a workspace
   */
  async getWorkspacePosts(
    workspaceId: string,
    options?: WorkspacePostsOptions,
  ): Promise<{ posts: (typeof posts.$inferSelect)[]; total: number }> {
    return listWorkspacePosts(db, workspaceId, options);
  }

  /**
   * Update a post
   */
  async updatePost(
    postId: string,
    workspaceId: string,
    userId: string,
    dto: UpdatePostDto,
    role?: CallerRole,
  ): Promise<typeof posts.$inferSelect> {
    const existingPost = await this.getPost(postId, workspaceId);
    const authorPolicy = this.authorPolicy(workspaceId, userId);

    // Moving someone else's post back to drafts is an approver's call
    // (QA #19). Editing and rescheduling it are not.
    if (dto.scheduledAt === null && existingPost.status !== 'draft') {
      assertMayRemoveFromPlan(existingPost, userId, role, 'move_to_drafts');
    }

    // Can't update published posts
    if (existingPost.status === 'published') {
      throw refusal('Cannot update a published post', 'POST_ALREADY_PUBLISHED');
    }

    // Moving a partly published post (to drafts or to a new time) would strand
    // its live targets on a row that can then be deleted. Refused up front.
    if (dto.scheduledAt !== undefined) {
      const state = publishedTargetState(existingPost.targets ?? []);
      if (state === 'all') {
        throw refusal(
          'Cannot update a published post',
          'POST_ALREADY_PUBLISHED',
        );
      }
      if (state === 'some') {
        throw refusal(
          'Some channels already published this post. It cannot be rescheduled or moved to drafts.',
          'POST_PARTLY_PUBLISHED',
        );
      }
    }

    // A past time is refused before the live job is cancelled or anything is
    // written, so a refusal leaves the post exactly as it was.
    if (dto.scheduledAt) {
      assertNotInPast(dto.scheduledAt);
    }

    // Build update data
    const updateData: Partial<typeof posts.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (dto.content !== undefined) {
      updateData.content = dto.content;
    }

    if (dto.mediaItems !== undefined) {
      updateData.mediaItems = dto.mediaItems;
    }

    if (dto.platformContent !== undefined) {
      updateData.platformContent = dto.platformContent;
    }

    if (dto.metadata !== undefined) {
      updateData.metadata = dto.metadata;
    }

    // Update targets if channels changed
    if (dto.targetChannelIds !== undefined) {
      const channelList = await this.validateChannels(
        workspaceId,
        dto.targetChannelIds,
      );
      updateData.targets = channelList.map((channel) => ({
        channelId: String(channel.id),
        platform: channel.platform as SupportedPlatform,
        status: 'draft' as PostStatus,
      }));
    }

    // "Needs approval" (metadata.approval). A client's metadata never sets or
    // clears it, a content change withdraws a grant, and a post may only
    // become or stay scheduled under a grant that covers its content.
    const nextContent: ApprovableContent = {
      content:
        updateData.content !== undefined
          ? updateData.content
          : existingPost.content,
      mediaItems: updateData.mediaItems ?? existingPost.mediaItems,
      platformContent:
        updateData.platformContent ?? existingPost.platformContent,
      targets: updateData.targets ?? existingPost.targets,
      // A metadata-only edit (a legacy row's firstComment, thread, poll,
      // title...) is a content change too: the publishers read them.
      metadata: updateData.metadata ?? existingPost.metadata,
    };
    const willBeScheduled =
      dto.scheduledAt !== undefined
        ? dto.scheduledAt !== null
        : existingPost.status === 'scheduled';
    // The workspace approval policy: a covered author's post with no approval
    // request may not become scheduled, nor have what it publishes changed
    // while scheduled. A pure time move of a post already scheduled is not
    // gated (calendar pull-sync moves posts that may predate the policy), and
    // it is pure only when nothing else that reaches the publishers changes:
    // the content fingerprint AND metadata (thread, poll, firstComment and
    // title live there on a legacy row).
    const metadataChanged =
      dto.metadata !== undefined &&
      canonicalJson(withoutApproval(dto.metadata) ?? {}) !==
        canonicalJson(withoutApproval(existingPost.metadata ?? {}) ?? {});
    if (
      willBeScheduled &&
      (existingPost.status !== 'scheduled' ||
        metadataChanged ||
        contentFingerprint(nextContent) !== contentFingerprint(existingPost))
    ) {
      assertPolicyAllowsDirectSend(
        (await authorPolicy()).covers,
        existingPost.metadata,
      );
    }
    if (readApproval(existingPost.metadata)) {
      // Under policy `none` the stored approval is inert: nothing is refused
      // against it and nothing is carried, so this write drops it.
      const stored = effectiveMetadata(
        (await authorPolicy()).policy,
        existingPost.metadata,
      );
      if (willBeScheduled) {
        assertApprovedFor(stored, nextContent);
      }
      updateData.metadata = {
        ...(withoutApproval(updateData.metadata ?? existingPost.metadata) ??
          {}),
        ...carryApproval(stored, nextContent),
      };
    } else if (updateData.metadata) {
      updateData.metadata = withoutApproval(updateData.metadata) ?? {};
    }

    // Every check that can refuse runs here, before the first side effect
    // (job cancel, row write, history). A draft promoted to `scheduled` faces
    // the same per-channel ceiling as one created scheduled — otherwise "save
    // as draft, then schedule" is a free bypass. Only on the draft -> scheduled
    // transition: a post already in `scheduled` is counted by
    // countQueuedForChannel itself, so re-saving it would be refused for
    // occupying its own slot.
    if (dto.scheduledAt && existingPost.status !== 'scheduled') {
      const scheduledTargets = updateData.targets ?? existingPost.targets ?? [];
      await this.postQueue.enforceQueueLimit(
        workspaceId,
        scheduledTargets.map((target) => String(target.channelId)),
      );
    }

    // Update scheduling
    let clearScheduledAt = false;
    if (dto.scheduledAt !== undefined) {
      // Cancel the existing publish job(s), whichever path scheduled them
      await this.cancelPublishJobs(existingPost);
      if (existingPost.jobId) {
        updateData.jobId = null;
      }

      if (dto.scheduledAt === null) {
        // Need to clear scheduledAt - will handle with raw SQL to avoid Drizzle timestamp null error
        clearScheduledAt = true;
        updateData.status = 'draft';
      } else {
        updateData.scheduledAt = dto.scheduledAt;
        updateData.status = 'scheduled';
      }
    }

    let updatedPost;

    // If we need to clear scheduledAt, use raw SQL to avoid Drizzle timestamp null error
    if (clearScheduledAt) {
      // First do the regular update without scheduledAt
      await db.update(posts).set(updateData).where(eq(posts.id, postId));

      // Then clear scheduledAt with raw SQL
      await db.execute(sql`
        UPDATE posts
        SET scheduled_at = NULL
        WHERE id = ${postId}
      `);

      // Re-fetch the post since we used raw SQL
      const [refetched] = await db
        .select()
        .from(posts)
        .where(and(eq(posts.id, postId), livePosts()));
      updatedPost = refetched;
    } else {
      const [result] = await db
        .update(posts)
        .set(updateData)
        .where(eq(posts.id, postId))
        .returning();
      updatedPost = result;
    }

    // Schedule new job if post is scheduled
    if (dto.scheduledAt) {
      await this.schedulePublishJob(postId, dto.scheduledAt);
    }

    // Record history
    await this.recordHistory(
      postId,
      'updated',
      existingPost.status,
      updatedPost.status,
      null,
      userId,
    );

    // Reflect the change on connected calendars: syncPost upserts the event for
    // a still-scheduled post, or removes it when the post was unscheduled.
    this.syncCalendarForPost(postId);

    return updatedPost;
  }

  /**
   * Delete a post
   */
  async deletePost(
    postId: string,
    workspaceId: string,
    userId: string,
    role?: CallerRole,
  ): Promise<void> {
    const post = await this.getPost(postId, workspaceId);

    // Deleting someone else's post is an approver's call (QA #19).
    assertMayRemoveFromPlan(post, userId, role, 'delete');

    // Some channels published and others did not: deleting the row would
    // orphan the live posts (spec §6.5). Checked before the plain published
    // case because a `published` row can still mix published and failed.
    const publishedState = publishedTargetState(post.targets ?? []);
    if (
      publishedState === 'some' ||
      derivePostStatus(post.status, post.targets ?? []) ===
        'partially_published'
    ) {
      throw refusal(
        'Some channels already published this post. Delete it from each platform instead.',
        'POST_PARTLY_PUBLISHED',
      );
    }

    // Can't delete published posts (they're already on platforms)
    if (post.status === 'published' || publishedState === 'all') {
      throw refusal(
        'Cannot delete a published post. It must be deleted from each platform individually.',
        'POST_ALREADY_PUBLISHED',
      );
    }

    // Cancel scheduled job(s) if any
    await this.cancelPublishJobs(post);

    // Load the calendar link rows into memory BEFORE deleting the post:
    // calendar_item_links cascade-delete with the post, so afterwards we'd lose
    // the external event ids. This is a fast DB read; if it fails we still
    // delete the post (calendar cleanup is best-effort and self-heals via
    // reconcile). The provider deletes themselves run in the BACKGROUND below,
    // so a slow/hanging calendar API can never stall or abort the post delete.
    let calendarLinks: Awaited<
      ReturnType<typeof this.calendarPushSync.loadPostLinks>
    > = [];
    try {
      calendarLinks = await this.calendarPushSync.loadPostLinks(postId);
    } catch (error) {
      this.logger.warn(
        `Failed to load calendar links for deleting post ${postId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // Soft delete (migration 0088). The row is kept for 30 days so a mistake
    // can be undone, then PostPurgeService removes it for good. Everything
    // below still runs — the calendar event is deleted, the queue job is
    // cancelled — so to the user and to every other part of the system the
    // post is gone the moment this returns.
    //
    // Guarded on livePosts() so deleting twice cannot overwrite the first
    // deletion's timestamp and silently extend the retention window.
    await db
      .update(posts)
      .set({
        deletedAt: new Date(),
        deletedById: userId,
        updatedAt: new Date(),
      })
      .where(and(eq(posts.id, postId), livePosts()));

    // Fire-and-forget the provider-side event deletes using the in-memory link
    // data (rows are already cascade-gone). Never awaited — the user's delete
    // returns fast even if Google/Graph is slow or hanging.
    if (calendarLinks.length > 0) {
      void this.calendarPushSync
        .deleteEventsForLinks(calendarLinks)
        .catch((error) => {
          this.logger.warn(
            `Background calendar event removal failed for deleted post ${postId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    }

    this.logger.log(`Post ${postId} deleted by user ${userId}`);
  }

  /**
   * Publish a post immediately to all target channels
   */
  async publishPost(
    postId: string,
    workspaceId: string,
    userId: string,
    options?: {
      triggeredBy?: 'user' | 'scheduler';
      /**
       * A resume of a paused channel (job data `heldOnly`): publish the held
       * targets, and leave a target that already failed as it is rather than
       * retrying it as a side effect of someone resuming another channel.
       */
      heldOnly?: boolean;
      /**
       * With heldOnly (job data `missedHeld`): the held targets missed their
       * time while their channel was disconnected. They are failed with
       * MISSED_HELD_MESSAGE, never published late.
       */
      missedHeld?: boolean;
      /**
       * What a target on a channel the user paused (or disconnected) does.
       * 'hold' waits for the resume / reconnect; 'refuse' (400
       * CHANNEL_PAUSED / CHANNEL_DISCONNECTED) is for a person pressing
       * Publish now. Defaults to hold for the scheduler, refuse otherwise;
       * an automated "publish now" (a drip occurrence) passes 'hold'.
       */
      onPaused?: 'hold' | 'refuse';
      /**
       * Whether a person is waiting on this publish ('publish_now': they see
       * its outcome where they pressed it) or it ran on its own
       * ('scheduled': the post's author is told through the realtime event).
       * Defaults from `triggeredBy`; a drip occurrence, published by the drip
       * job with nobody watching, passes 'scheduled'.
       */
      trigger?: PublishTrigger;
    },
  ): Promise<typeof posts.$inferSelect> {
    const triggeredBy = options?.triggeredBy ?? 'user';
    const trigger: PublishTrigger =
      options?.trigger ??
      (triggeredBy === 'scheduler' ? 'scheduled' : 'publish_now');
    const heldOnly = options?.heldOnly === true;
    const missedHeld = heldOnly && options?.missedHeld === true;
    const onPaused =
      options?.onPaused ?? (triggeredBy === 'scheduler' ? 'hold' : 'refuse');
    let post = await this.getPost(postId, workspaceId);

    if (post.status === 'published') {
      throw new BadRequestException('Post is already published');
    }

    if (post.status === 'publishing') {
      // A row that has sat in `publishing` past the sweeper's threshold was
      // abandoned by a process that is no longer alive (see
      // StrandedPostSweeperService). Refusing it outright left those posts
      // unrecoverable by hand — the author was told "currently being
      // published" indefinitely. Resolve it from what actually happened,
      // then let this attempt proceed against the repaired row.
      //
      // Still refused inside the window: a publish really can be running,
      // and a second one would double-post.
      const repaired = await this.sweeper.resolveIfStranded(postId);
      if (!repaired) {
        throw new BadRequestException('Post is currently being published');
      }
      // Re-read rather than recurse: the repaired row drives the rest of this
      // method, and a recursive call could loop if the repair ever failed to
      // move the status.
      post = await this.getPost(postId, workspaceId);
      if (post.status === 'publishing') {
        throw new BadRequestException('Post is currently being published');
      }
    }

    if (!post.targets || post.targets.length === 0) {
      throw new BadRequestException('Post has no target channels');
    }

    // "Needs approval". Only on a person's click: every way into 'scheduled'
    // is already guarded, and a refusal at fire time would leave the post
    // stuck in 'scheduled'.
    if (triggeredBy === 'user') {
      const authorPolicy = this.authorPolicy(workspaceId, userId);
      // Under policy `none` the stored approval is inert.
      const stored = await storedApprovalMetadata(authorPolicy, post.metadata);
      // The workspace approval policy, on a person's own "Publish now" only:
      // a drip occurrence calls with the default triggeredBy and
      // trigger 'scheduled', and its posts never carry an approval.
      if (trigger === 'publish_now') {
        assertPolicyAllowsDirectSend((await authorPolicy()).covers, stored);
      }
      assertApprovedFor(stored, post);
    }

    // Channels the user paused or disconnected. A person publishing now is
    // told so; a scheduled job (or a drip occurrence) holds those targets
    // instead of failing them.
    const paused = await this.pausedChannelsOf(post);
    if (paused.size > 0 && onPaused === 'refuse') {
      throw publishRefusalFor(paused);
    }
    const isPausedTarget = (t: PostTarget): boolean =>
      t.status !== 'published' && paused.has(String(t.channelId));
    const holdReasonOf = (t: PostTarget): HeldReason =>
      paused.get(String(t.channelId))?.reason ?? HELD_REASON;

    // Every target still to go is on a paused channel: hold them all. The
    // post stays (or, for a drip occurrence, becomes) `scheduled` - never
    // `publishing`, no retry burned.
    const pending = post.targets.filter((t) => t.status !== 'published');
    if (pending.length > 0 && pending.every(isPausedTarget)) {
      return this.holdPausedTargets(
        post,
        isPausedTarget,
        holdReasonOf,
        userId,
        trigger,
      );
    }

    const previousStatus = post.status;

    // Update status to publishing
    await db
      .update(posts)
      .set({ status: 'publishing', updatedAt: new Date() })
      .where(eq(posts.id, postId));

    await this.recordHistory(
      postId,
      'publishing',
      post.status,
      'publishing',
      null,
      userId,
    );

    this.emitPostStatusChanged({
      workspaceId,
      postId,
      previousStatus,
      status: 'publishing',
      targets: post.targets,
      publishedAt: post.publishedAt ?? null,
      lastError: null,
      triggeredBy,
      triggeredByUserId: userId,
      authorId: post.createdById ?? null,
      trigger,
    });

    // Publish to each channel
    const updatedTargets: PostTarget[] = [];
    let allSuccess = true;
    let anySuccess = false;
    // A success from THIS run (not a carried-over one) — only that restamps
    // the post's publishedAt.
    let newSuccess = false;
    // Targets held for a paused channel; any keeps the post `scheduled`.
    const heldChannels = new Map<string, string>();
    // Soonest moment a rate-limited target may be retried, in ms from now;
    // null when nothing was rate-limited. Tracked separately from
    // `heldChannels` on purpose: that map drives
    // `requeueIfResumedMeanwhile`, which asks whether a CHANNEL was resumed —
    // a question a rate limit never answers. A rate limit releases itself on
    // a timer, so it needs its own re-enqueue.
    let rateLimitRetryMs: number | null = null;
    /**
     * Soonest moment a transiently-failed target should be tried again.
     * Kept apart from `rateLimitRetryMs` only so the log can say which it is;
     * both feed the one re-enqueue below.
     */
    let transientRetryMs: number | null = null;
    // The targets THIS run tried (published, failed or reminded). A target
    // carried over untouched - live already, held, or an old failure a
    // resume leaves alone - is not in it, so a client tells only the news.
    const attemptedChannelIds: string[] = [];
    const now = new Date();

    for (const storedTarget of post.targets) {
      // A retry must not re-post to a channel that already went out — that
      // would duplicate the live post. Carry it over untouched; it still
      // counts as a success for the post's final status.
      if (storedTarget.status === 'published') {
        updatedTargets.push(storedTarget);
        anySuccess = true;
        continue;
      }

      // Paused or disconnected by the user: hold it, neither published nor
      // failed.
      if (isPausedTarget(storedTarget)) {
        const reason = holdReasonOf(storedTarget);
        updatedTargets.push(holdTarget(storedTarget, now, reason));
        heldChannels.set(String(storedTarget.channelId), '');
        await this.recordHistory(
          postId,
          'held',
          'publishing',
          post.status,
          storedTarget.channelId,
          userId,
          { platform: storedTarget.platform, reason },
        );
        continue;
      }

      // Its channel came back long after this target's time: fail it as
      // missed rather than publish it late without anyone asking.
      if (missedHeld && isHeld(storedTarget)) {
        updatedTargets.push({
          ...releaseTarget(storedTarget),
          status: 'failed',
          errorMessage: MISSED_HELD_MESSAGE,
          warnings: undefined,
        });
        allSuccess = false;
        await this.recordHistory(
          postId,
          'failed',
          'publishing',
          'failed',
          storedTarget.channelId,
          userId,
          {
            platform: storedTarget.platform,
            errorMessage: MISSED_HELD_MESSAGE,
          },
        );
        continue;
      }

      // A resume publishes what was held; a target that had already failed
      // stays failed until someone retries it.
      if (
        heldOnly &&
        !isHeld(storedTarget) &&
        storedTarget.status === 'failed'
      ) {
        updatedTargets.push(storedTarget);
        allSuccess = false;
        continue;
      }

      // A rate-limit hold whose window reopened, but whose time has long
      // passed: fail it as missed rather than publish it late.
      //
      // This must run BEFORE releaseTarget below, and before the limit checks.
      // Once the window clears, both checks return `allowed` and the target
      // publishes — so a grace check placed after the publish can only ever
      // catch a target that was re-held on the same run, which is to say only
      // while the limit is still full. That is the one case where lateness
      // does not matter yet.
      //
      // Same reasoning and same message as the `missedHeld` branch above; the
      // difference is only which hold reason got here.
      if (
        isSelfReleasing(storedTarget) &&
        isMissedRelease(post.scheduledAt, PUBLISH_LATE_GRACE_MS, now)
      ) {
        updatedTargets.push({
          ...releaseTarget(storedTarget),
          status: 'failed',
          errorMessage: MISSED_HELD_MESSAGE,
          // The reason it waited is why it is now too late, so it is the
          // code worth keeping: 'rate_limited' or 'transient'.
          errorCode:
            storedTarget.heldReason === HELD_REASON_TRANSIENT
              ? 'transient'
              : 'rate_limited',
          warnings: undefined,
        });
        allSuccess = false;
        this.logger.warn(
          `Post ${postId} target ${String(storedTarget.channelId)} was rate-limited and its time has passed; failing it as missed rather than publishing late`,
        );
        await this.recordHistory(
          postId,
          'rate_limited',
          'publishing',
          'failed',
          storedTarget.channelId,
          userId,
          {
            platform: storedTarget.platform,
            errorMessage: MISSED_HELD_MESSAGE,
          },
        );
        continue;
      }

      // Attempted now, so no longer held - and no longer carrying the last
      // attempt's failure. A target that failed earlier keeps `status:
      // 'failed'` and its old errorCode through a plain release, so a retry
      // that is then HELD would store a target reading `failed` under a post
      // reading `scheduled`, with the hold invisible in the API.
      const target = reattemptTarget(storedTarget);
      attemptedChannelIds.push(String(target.channelId));

      // "Publish: Remind me" (Instagram / Facebook): the platform is not
      // called. The person is notified with everything copied and posts it
      // by hand. No rate limit applies and no metrics trail is enqueued:
      // there is no platform post to measure.
      if (isReminderTarget(target.platform, post.platformContent)) {
        try {
          await this.reminders.send({
            userId,
            workspaceId,
            postId,
            channelId: target.channelId,
            content: reminderContent(target.platform, post),
          });
          updatedTargets.push({
            ...target,
            status: REMINDER_TARGET_STATUS,
            reminderSentAt: new Date().toISOString(),
            errorMessage: undefined,
            errorCode: undefined,
          });
          anySuccess = true;
          newSuccess = true;
          await this.recordHistory(
            postId,
            'reminder_sent',
            'publishing',
            REMINDER_TARGET_STATUS,
            target.channelId,
            userId,
            { platform: target.platform },
          );
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : 'Unknown error';
          this.logger.error(
            `Failed to send the reminder for channel ${target.channelId}: ${errorMessage}`,
          );
          updatedTargets.push({
            ...target,
            status: 'failed',
            errorMessage: `${REMINDER_FAILURE_PREFIX}: ${errorMessage}`,
            // Our own notification failed, not the platform: never through
            // the platform classifier ("Couldn't reach Instagram" would lie).
            errorCode: 'reminder_failed',
          });
          allSuccess = false;
        }
        continue;
      }

      try {
        // Check global rate limit for this platform
        const globalRateLimit = await this.rateLimiterService.checkRateLimit(
          target.platform,
        );
        if (!globalRateLimit.allowed) {
          // The app-wide runaway brake, not a customer quota — see
          // PLATFORM_RATE_LIMITS. Reaching it means something is publishing in
          // a loop, so it is logged loudly, but the post is still held rather
          // than failed: the customer did nothing wrong.
          this.logger.error(
            `Runaway brake hit for ${target.platform}; holding post ${postId}. Retry after ${globalRateLimit.retryAfterMs}ms`,
          );
          const held = holdRateLimited(target, now);
          updatedTargets.push(held);
          // Set for the same reason the two rate-limit holds set it: the
          // status ladder checks `anyHeld` first, so this changes no outcome
          // today, but a held target is not a success and a later reader of
          // `allSuccess` placed before that check would call this published.
          allSuccess = false;
          if (held.heldReason === HELD_REASON_RATE_LIMITED) {
            rateLimitRetryMs = soonestRetry(
              rateLimitRetryMs,
              globalRateLimit.retryAfterMs,
            );
          }
          allSuccess = false;

          await this.recordHistory(
            postId,
            'rate_limited',
            'publishing',
            'held',
            target.channelId,
            userId,
            {
              platform: target.platform,
              errorMessage: 'Global rate limit exceeded',
              retryAfterMs: globalRateLimit.retryAfterMs,
              resetAt: globalRateLimit.resetAt,
            },
          );
          continue;
        }

        // Check per-channel rate limit
        const channelRateLimit =
          await this.rateLimiterService.checkChannelRateLimit(
            target.platform,
            target.channelId,
          );
        if (!channelRateLimit.allowed) {
          // The real limit: this account has published its allowance. Held
          // until the window reopens, which the limiter states exactly.
          this.logger.warn(
            `Channel rate limit reached for ${target.platform}:${target.channelId}; holding post ${postId}. Retry after ${channelRateLimit.retryAfterMs}ms`,
          );
          const held = holdRateLimited(target, now);
          updatedTargets.push(held);
          if (held.heldReason === HELD_REASON_RATE_LIMITED) {
            rateLimitRetryMs = soonestRetry(
              rateLimitRetryMs,
              channelRateLimit.retryAfterMs,
            );
          }
          allSuccess = false;

          await this.recordHistory(
            postId,
            'rate_limited',
            'publishing',
            'held',
            target.channelId,
            userId,
            {
              platform: target.platform,
              errorMessage: 'Per-channel rate limit exceeded',
              retryAfterMs: channelRateLimit.retryAfterMs,
              resetAt: channelRateLimit.resetAt,
            },
          );
          continue;
        }

        const result = await this.publishToChannel(post, target);

        // Record the request for rate limiting tracking (both global and per-channel)
        await Promise.all([
          this.rateLimiterService.recordRequest(target.platform),
          this.rateLimiterService.recordChannelRequest(
            target.platform,
            target.channelId,
          ),
        ]);

        updatedTargets.push({
          ...target,
          status: 'published',
          platformPostId: result.platformPostId,
          platformPostUrl: result.platformPostUrl,
          publishedAt: new Date().toISOString(),
          // A target that failed before and went out now: the old failure
          // must not ride the live post.
          errorMessage: undefined,
          errorCode: undefined,
          ...(result.itemResults?.length
            ? { itemResults: result.itemResults }
            : {}),
          // Soft steps that failed after the post went live (first comment,
          // cover, alt text...): kept, so the post reads "published with
          // issues" instead of silently missing a setting. Only this run's.
          warnings: undefined,
          ...warningsField(result.metadata),
        });
        anySuccess = true;
        newSuccess = true;

        await this.enqueuePostSnapshotTrail(
          postId,
          parseInt(target.channelId, 10),
          target.platform,
        );

        await this.recordHistory(
          postId,
          'published',
          'publishing',
          'published',
          target.channelId,
          userId,
          {
            platform: target.platform,
            platformPostId: result.platformPostId,
            platformPostUrl: result.platformPostUrl,
          },
        );
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        this.logger.error(
          `Failed to publish to channel ${target.channelId}: ${errorMessage}`,
        );

        // One classifier for Publish now and the scheduled job.
        const classified = classifyPublishError(error);

        // A RETRYABLE failure is held, not failed.
        //
        // `classifyPublishError` has always computed `retryable` - true for a
        // 502/503/504, a timeout, a dropped connection - and nothing read it:
        // every caller took `.code` and threw the flag away. So a platform
        // hiccup wrote `status: 'failed'`, and because this catch swallows the
        // error the job COMPLETED, so BullMQ never retried either. The post
        // was dead because the platform was briefly unavailable.
        //
        // Held instead, exactly as a rate limit is: status untouched, the post
        // stays `scheduled`, and it is re-enqueued on a delay below. The 6h
        // `PUBLISH_LATE_GRACE_MS` still caps how long it may keep waiting.
        //
        // NOT applied to a partial publish: part of the post is already live
        // on the platform, so this attempt is over - retrying is the author's
        // call, with `itemResults` telling the retry where to resume.
        //
        // Keyed on `retryable`, not on one code: the platform's OWN 429 is
        // classified `rate_limited`, retryable, and arrives here rather than
        // at the pre-check - our limiter thought there was budget and the
        // platform disagreed. Failing it permanently is the very bug this
        // branch exists to fix, so both retryable codes are held.
        const retryTransient =
          classified.retryable &&
          !(error instanceof PartialPublishError) &&
          !isMissedRelease(post.scheduledAt, PUBLISH_LATE_GRACE_MS, now);

        if (retryTransient) {
          // A platform 429 has no window to read here (no retry-after is
          // parsed from a thrown error), so it waits the limiter's floor;
          // an outage announces no reopening time either and waits 5m.
          const limited = classified.code === 'rate_limited';
          const held = limited
            ? {
                ...holdRateLimited(target, now),
                errorMessage,
                errorCode: 'rate_limited' as const,
              }
            : holdTransient(target, now, errorMessage);
          updatedTargets.push(held);
          if (held.heldReason === HELD_REASON_RATE_LIMITED) {
            rateLimitRetryMs = soonestRetry(
              rateLimitRetryMs,
              RATE_LIMIT_MIN_DELAY_MS,
            );
          } else if (held.heldReason === HELD_REASON_TRANSIENT) {
            transientRetryMs = soonestRetry(
              transientRetryMs,
              TRANSIENT_RETRY_DELAY_MS,
            );
          }
          this.logger.warn(
            `${limited ? 'Platform rate limit' : 'Transient failure'} on channel ${String(target.channelId)} for post ${postId}; holding rather than failing: ${errorMessage}`,
          );
          await this.recordHistory(
            postId,
            'held',
            'publishing',
            'scheduled',
            target.channelId,
            userId,
            {
              platform: target.platform,
              errorMessage,
              heldReason: held.heldReason,
              retryAfterMs: limited
                ? RATE_LIMIT_MIN_DELAY_MS
                : TRANSIENT_RETRY_DELAY_MS,
            },
          );
          continue;
        }

        updatedTargets.push({
          ...target,
          status: 'failed',
          errorMessage,
          errorCode: classified.code,
          warnings: undefined,
          // Part of the post is live (one Pin per image): keep what went
          // out, so the retry resumes after it rather than repeating it.
          ...(error instanceof PartialPublishError
            ? { itemResults: error.itemResults }
            : {}),
        });
        allSuccess = false;

        await this.recordHistory(
          postId,
          'failed',
          'publishing',
          'failed',
          target.channelId,
          userId,
          {
            platform: target.platform,
            errorMessage,
          },
        );
      }
    }

    // The grace is enforced before the publish attempt, at the top of the
    // loop — once a limit window reopens the target simply publishes, so a
    // check here could only ever catch a target still held by a full limit.
    const heldForRateLimit = updatedTargets.some(
      (t) => t.heldReason === HELD_REASON_RATE_LIMITED,
    );
    // A transient platform failure is held the same way and needs the same
    // delayed job, so it joins `anyHeld` below and keeps the post `scheduled`.
    const heldForTransient = updatedTargets.some(
      (t) => t.heldReason === HELD_REASON_TRANSIENT,
    );

    // Determine final status
    let finalStatus: PostStatus;
    const anyHeld =
      heldChannels.size > 0 || heldForRateLimit || heldForTransient;
    if (anyHeld) {
      // Part of the post still waits — for a paused channel, or for a rate
      // limit window to reopen. Either way it stays scheduled.
      finalStatus = 'scheduled';
    } else if (allSuccess) {
      finalStatus = 'published';
    } else if (anySuccess) {
      finalStatus = 'partially_published';
    } else {
      finalStatus = 'failed';
    }

    // Update post with results - build data conditionally to avoid Drizzle null timestamp errors
    const postUpdateData: any = {
      status: finalStatus,
      targets: updatedTargets,
      updatedAt: new Date(),
      // A held post that never had a time (a drip occurrence published now)
      // takes this moment, so resume sends it at once and the Planner can
      // place it.
      ...(anyHeld && !post.scheduledAt ? { scheduledAt: now } : {}),
    };
    // The post's publishedAt is when it FIRST went out: a retry that lands
    // later must not restamp it, or the post jumps to the retry's day on
    // every calendar that places posts by it.
    if (newSuccess && !post.publishedAt) {
      postUpdateData.publishedAt = new Date();
    }
    // `allSuccess` is false for a hold as well as a failure — a rate-limited
    // target did not publish, so the publish was not wholly successful — but a
    // post that is merely waiting has no error. Writing one here would be read
    // back as a failure: present-post uses `lastError` as the fallback text
    // for a failed target, and emitPostStatusChanged ships it, so a
    // `scheduled` post would carry "Some channels failed to publish" and could
    // later surface that against an unrelated failure.
    //
    // There are three hold kinds and they do NOT agree on `allSuccess`: a
    // pause never touches it, while a rate limit and a transient failure set
    // it false. That disagreement is harmless only because `anyHeld` is
    // checked ahead of `allSuccess` in the status ladder above, which is why
    // `nothingFailed` - a property of the TARGETS, not of this flag - is what
    // actually guards `lastError` here.
    const nothingFailed = updatedTargets.every((t) => t.status !== 'failed');
    postUpdateData.lastError =
      allSuccess || nothingFailed ? null : 'Some channels failed to publish';
    const [updatedPost] = await db
      .update(posts)
      .set(postUpdateData)
      .where(eq(posts.id, postId))
      .returning();

    if (updatedPost && heldChannels.size > 0) {
      await this.requeueIfResumedMeanwhile(updatedPost, heldChannels);
    }

    // A rate-limited hold releases itself, so it needs a job waiting for the
    // moment the window reopens. Without this the post would sit `scheduled`
    // with no job until the reconciler noticed — which it would, but up to 15
    // minutes later and without knowing when the limit actually lifts.
    //
    // The job also keeps the reconciler away: it skips a post whose job is
    // still pending, so the two never both re-arm the same post.
    //
    // A transient platform failure is the same shape - held, released by time
    // alone - so it shares this one job. `soonestRetry` picks the earlier of
    // the two when a post has both: a target held by the later one is simply
    // held again on that run, which is correct, while waiting for the later
    // would hold the earlier needlessly.
    const selfReleaseRetryMs = soonestRetry(
      rateLimitRetryMs,
      transientRetryMs ?? undefined,
    );
    if (
      updatedPost &&
      (heldForRateLimit || heldForTransient) &&
      selfReleaseRetryMs !== null
    ) {
      try {
        await enqueueHeldPost(this.publishingQueue, db, updatedPost, now, {
          delayMs: selfReleaseRetryMs,
        });
        this.logger.log(
          // Names BOTH when both fired: the delay is the soonest of the two,
          // so attributing it to one reason misleads whoever reads this line
          // during an outage - and this is the line an operator reads.
          `Post ${postId} held for ${
            heldForRateLimit && heldForTransient
              ? 'a rate limit and a transient platform failure'
              : heldForRateLimit
                ? 'a rate limit'
                : 'a transient platform failure'
          }; retrying in ${Math.ceil(selfReleaseRetryMs / 60_000)} min`,
        );
      } catch (error) {
        // Leaving the post `scheduled` with no job is recoverable — the
        // reconciler re-arms exactly this shape — so a queue failure must not
        // throw here and burn a BullMQ retry on work that already published
        // its other targets.
        this.logger.error(
          `Could not re-enqueue rate-limited post ${postId}; the reconciler will pick it up: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    if (!updatedPost) {
      // The post row is gone (e.g. campaign `pause` deleted it) even though
      // publishing already completed above. Don't dereference a missing row
      // — that would throw AFTER the content already went live, which would
      // trip a BullMQ retry and publish a second time on `resume`. There's
      // nothing left to update/sync/emit for a deleted post, so bail here.
      this.logger.warn(
        `Post ${postId} vanished during publish (likely paused/deleted); skipping post-publish bookkeeping`,
      );
      return post;
    }

    // Sync the outcome back to the originating campaign slot (if this post
    // was materialized from one) and auto-complete the campaign when no
    // slots remain outstanding. No-ops internally when metadata.campaignId
    // is absent. Never let a sync failure fail (or duplicate, via BullMQ
    // retry) an otherwise-successful publish — same fire-and-forget
    // error boundary as `syncCalendarForPost` above.
    // A drip occurrence that was held for a paused channel and has now gone
    // out (or failed) on resume: its drip post learns the outcome. No-op for
    // every other post, and for the drip processor's own first attempt.
    if (!anyHeld) {
      void syncHeldDripPost(db, updatedPost).catch((error) => {
        this.logger.warn(
          `Drip post sync failed for post ${postId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }

    void this.campaignStatusSync.syncFromPost(updatedPost).catch((error) => {
      this.logger.warn(
        `Campaign slot sync failed for post ${postId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });

    this.emitPostStatusChanged({
      workspaceId,
      postId,
      previousStatus: 'publishing',
      status: finalStatus,
      targets: updatedTargets,
      publishedAt: updatedPost.publishedAt ?? null,
      lastError: updatedPost.lastError ?? null,
      triggeredBy,
      triggeredByUserId: userId,
      authorId: updatedPost.createdById ?? post.createdById ?? null,
      trigger,
      attemptedChannelIds,
    });

    // Post has left 'scheduled' status; syncPost will remove the (now stale)
    // calendar event since it is no longer a schedulable item.
    this.syncCalendarForPost(postId);

    this.logger.log(
      `Post ${postId} publishing completed with status: ${finalStatus}`,
    );

    // C1/C1a: a scheduled publish that failed tells the people behind it.
    // Not awaited, so email never slows or fails the publish.
    void this.failureNotifier
      .onPublishOutcome(updatedPost, triggeredBy)
      .catch((error) => {
        this.logger.warn(
          `Post failure notice failed for post ${postId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    return updatedPost;
  }

  /**
   * The post's target channels that hold their posts: paused by the user, or
   * disconnected (soft disconnect - its posts wait for an undo or a
   * reconnect). id -> name and why. Not the plan lock (`is_active = false`):
   * that one fails at `getAccessToken`, as it always has.
   */
  private async pausedChannelsOf(
    post: Pick<typeof posts.$inferSelect, 'workspaceId' | 'targets'>,
  ): Promise<Map<string, HoldingChannel>> {
    const ids = [
      ...new Set(
        (post.targets ?? [])
          .map((t) => parseInt(String(t.channelId), 10))
          .filter((id) => Number.isFinite(id)),
      ),
    ];
    if (ids.length === 0) return new Map();
    const rows = await db
      .select({
        id: socialMediaChannels.id,
        accountName: socialMediaChannels.accountName,
        pausedAt: socialMediaChannels.pausedAt,
        connectionStatus: socialMediaChannels.connectionStatus,
      })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.workspaceId, post.workspaceId),
          inArray(socialMediaChannels.id, ids),
          or(
            isNotNull(socialMediaChannels.pausedAt),
            eq(socialMediaChannels.connectionStatus, 'disconnected'),
          ),
        ),
      );
    const holding = new Map<string, HoldingChannel>();
    for (const r of rows ?? []) {
      const reason = holdingReasonOf(r);
      if (reason) holding.set(String(r.id), { name: r.accountName, reason });
    }
    return holding;
  }

  /**
   * Hold every remaining target of a post whose channels are all paused.
   *
   * A scheduled post only has `targets` written: it stays `scheduled` and
   * nothing is emitted, because nothing about it changed for anyone looking
   * at it. A post that was not scheduled yet (a drip occurrence published
   * now) becomes `scheduled` at this moment, so resume finds it and the
   * processor sends it; that change is emitted like any other.
   */
  private async holdPausedTargets(
    post: typeof posts.$inferSelect,
    isPausedTarget: (t: PostTarget) => boolean,
    holdReasonOf: (t: PostTarget) => HeldReason,
    userId: string,
    trigger: PublishTrigger,
  ): Promise<typeof posts.$inferSelect> {
    const now = new Date();
    const held = post.targets.filter(isPausedTarget);
    const targets = post.targets.map((t) =>
      isPausedTarget(t) ? holdTarget(t, now, holdReasonOf(t)) : t,
    );
    const becomesScheduled = post.status !== 'scheduled';
    const [updated] = await db
      .update(posts)
      .set({
        targets,
        status: 'scheduled',
        ...(post.scheduledAt ? {} : { scheduledAt: now }),
        updatedAt: now,
      })
      // Only from the status read above: never over a concurrent change.
      .where(and(eq(posts.id, post.id), eq(posts.status, post.status)))
      .returning();

    for (const t of held) {
      await this.recordHistory(
        post.id,
        'held',
        post.status,
        'scheduled',
        t.channelId,
        userId,
        { platform: t.platform, reason: holdReasonOf(t) },
      );
    }
    this.logger.log(
      `Post ${post.id} held: every remaining channel is paused or disconnected`,
    );

    if (becomesScheduled && updated) {
      this.emitPostStatusChanged({
        workspaceId: post.workspaceId,
        postId: post.id,
        previousStatus: post.status,
        status: 'scheduled',
        targets,
        publishedAt: post.publishedAt ?? null,
        lastError: post.lastError ?? null,
        triggeredBy: 'scheduler',
        triggeredByUserId: userId,
        authorId: post.createdById ?? null,
        trigger,
      });
      this.syncCalendarForPost(post.id);
    }

    const result = updated ?? { ...post, targets };
    await this.requeueIfResumedMeanwhile(
      result,
      new Map(held.map((t) => [String(t.channelId), ''])),
    );
    return result;
  }

  /**
   * Close the race with a resume. The resume clears `paused_at` and then
   * looks for held targets; this job read `paused_at` and then wrote them.
   * If the resume ran between the two, it found nothing to re-enqueue, so
   * re-read the pause here: a channel that is no longer paused gets its post
   * enqueued now. Both sides doing it is harmless - the processor runs only
   * the job `posts.job_id` names.
   */
  private async requeueIfResumedMeanwhile(
    post: typeof posts.$inferSelect,
    heldChannels: Map<string, string>,
  ): Promise<void> {
    try {
      const stillPaused = await this.pausedChannelsOf(post);
      const resumed = [...heldChannels.keys()].some(
        (id) => !stillPaused.has(id),
      );
      if (resumed) {
        await enqueueHeldPost(this.publishingQueue, db, post);
      }
    } catch (error) {
      // The resume is idempotent: pressing it again re-enqueues the post.
      this.logger.warn(
        `Could not re-check the pause for held post ${post.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Enqueue the first post-metric snapshot job for platforms that have an analytics adapter.
   * The processor cascades subsequent buckets after each snapshot completes.
   */
  private async enqueuePostSnapshotTrail(
    postId: string,
    channelId: number,
    platform: string,
  ): Promise<void> {
    if (!this.adapters.has(platform as SupportedPlatform)) return;
    const adapter = this.adapters.get(platform as SupportedPlatform);
    const profile = adapter.pollingProfile;
    const buckets = profile.schedulePerContentType[profile.defaultContentType];
    if (!buckets || buckets.length === 0) return;
    const firstBucket = buckets[0];
    const delayMap: Record<string, number> = {
      '30m': 30 * 60_000,
      '1h': 60 * 60_000,
      '6h': 6 * 60 * 60_000,
      '24h': 24 * 60 * 60_000,
      '3d': 3 * 24 * 60 * 60_000,
      '7d': 7 * 24 * 60 * 60_000,
      '30d': 30 * 24 * 60 * 60_000,
    };
    const delay = delayMap[firstBucket] ?? 60 * 60_000;
    await this.snapshotQueue.add(
      'post-metric-snapshot',
      { postId, channelId, ageBucket: firstBucket },
      { delay },
    );
    this.logger.log(
      `Enqueued post-metric-snapshot trail for post ${postId} on ${platform} (channel ${channelId}), first bucket: ${firstBucket} in ${delay / 60_000}min`,
    );
  }

  /**
   * Publish to a specific channel using platform-specific publisher
   */
  private async publishToChannel(
    post: typeof posts.$inferSelect,
    target: PostTarget,
  ): Promise<PublishResult> {
    // Convert channelId from string to number (stored as string in JSONB)
    const channelId = parseInt(target.channelId, 10);
    if (isNaN(channelId)) {
      throw new Error('Invalid channel ID');
    }

    // Get channel info
    const channel = await this.channelService.getChannelById(
      channelId,
      post.workspaceId,
    );

    if (!channel) {
      throw new Error('Channel not found');
    }

    if (channel.connectionStatus !== 'connected') {
      const message = `Channel is not connected (status: ${channel.connectionStatus})`;
      // An ended login is the network signing Schedura out: Reconnect fixes
      // it. Other states ('error', 'refreshing') are left to the classifier.
      throw channel.connectionStatus === 'expired' ||
        channel.connectionStatus === 'revoked'
        ? new ClassifiedPublishError(message, 'auth_failed')
        : new Error(message);
    }

    // This channel's own caption and media: the composer's
    // `overrides`, else the legacy flat keys, else the shared post.
    const platformContent = post.platformContent?.[target.platform];
    const { text: content, mediaItems } = channelContent(post, target.platform);

    // Merge per-platform settings into the publisher's metadata.
    // The composer stores Pinterest boardId, YouTube title, Reddit subreddit,
    // etc. inside platformContent[platform].platformSpecific — without this
    // merge, publishers receive only post.metadata (which has top-level
    // composer fields like hashtags, title, source) and fail on platform-
    // specific requirements. Per-platform fields take precedence over the
    // legacy top-level metadata when keys collide.
    const ownFields = (platformContent as Record<string, any>)
      ?.platformSpecific as Record<string, any> | undefined;
    const platformSpecific = ownFields ?? {};
    // Never another platform's thread or poll: a row scheduled before the
    // composer stopped copying X's thread into the shared metadata still
    // holds that copy (see lib/publish-metadata.ts).
    const postMetadata = sharedMetadataFor(
      post.metadata as Record<string, any> | null,
      target.platform,
      ownFields,
    );
    // Facebook and LinkedIn also read YouTube's designed thumbnail from
    // here (`sharedThumbnailUrl`), the picture the composer shows them as
    // "Same as YouTube".
    const mergedMetadata: Record<string, any> = withSharedThumbnail(
      {
        ...postMetadata,
        ...platformSpecific,
        // Messaging platforms (Slack/Discord) read their sub-destination
        // (which channel to post to) from here; absent for social platforms.
        ...(target.destination ? { destination: target.destination } : {}),
      },
      target.platform,
      (post.targets ?? []).map((t) => t.platform),
      post.platformContent,
    );

    // Decrypt access token
    const accessToken = await this.channelService.getAccessToken(
      channelId,
      post.workspaceId,
    );

    // Get the appropriate publisher for this platform
    const publisher = this.publisherFactory.getPublisher(target.platform);

    // Publish using the platform-specific publisher
    return await publisher.publish({
      content,
      mediaItems,
      metadata: mergedMetadata,
      accessToken,
      platformAccountId: channel.platformAccountId,
      channelMetadata: channel.metadata || {},
      channelId,
      // What an earlier attempt at this target already published, so a
      // multi-item publisher (one Pin per image) skips it on the retry.
      ...(target.itemResults?.length
        ? { previousItemResults: target.itemResults }
        : {}),
    });
  }

  /**
   * Validate channels belong to workspace and are connected
   */
  private async validateChannels(
    workspaceId: string,
    channelIds: string[],
  ): Promise<(typeof socialMediaChannels.$inferSelect)[]> {
    if (channelIds.length === 0) {
      throw new BadRequestException('At least one target channel is required');
    }

    // Convert string IDs to numbers for the query
    const numericIds = channelIds.map((id) => parseInt(id, 10));

    const channelList = await db
      .select()
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.workspaceId, workspaceId),
          inArray(socialMediaChannels.id, numericIds),
        ),
      );

    if (channelList.length !== channelIds.length) {
      throw new BadRequestException(
        'One or more channels not found in workspace',
      );
    }

    // Check all channels are connected
    const disconnected = channelList.filter(
      (c) => c.connectionStatus !== 'connected',
    );
    if (disconnected.length > 0) {
      throw new BadRequestException(
        `Channel(s) not connected: ${disconnected.map((c) => c.accountName).join(', ')}`,
      );
    }

    // A channel locked by a downgrade stays connected — its tokens and history
    // are intact and it comes back on upgrade — but it must not publish, or the
    // plan ceiling would mean nothing.
    const locked = channelList.filter((c) => c.isActive === false);
    if (locked.length > 0) {
      throw new BadRequestException(
        `Channel(s) locked by your current plan: ${locked
          .map((c) => c.accountName)
          .join(', ')}. Upgrade or free up a channel slot to use them again.`,
      );
    }

    return channelList;
  }

  /**
   * Record post history
   */
  /**
   * One `post_history` row.
   *
   * `executor` lets a caller inside a transaction write the history on the
   * SAME connection, so the post and the record of its creation commit
   * together. It defaults to the pool, so the eleven callers that are not in a
   * transaction are unchanged.
   */
  private async recordHistory(
    postId: string,
    action: string,
    previousStatus: string | null,
    newStatus: string,
    channelId: string | null,
    performedById: string,
    details?: Record<string, any>,
    executor: Pick<typeof db, 'insert'> = db,
  ): Promise<void> {
    await executor.insert(postHistory).values({
      postId,
      action,
      previousStatus,
      newStatus,
      channelId: channelId ? parseInt(channelId, 10) : null,
      performedById,
      details,
    });
  }

  /**
   * Get post history
   */
  async getPostHistory(
    postId: string,
    workspaceId: string,
  ): Promise<(typeof postHistory.$inferSelect)[]> {
    // Verify post exists and belongs to workspace
    await this.getPost(postId, workspaceId);

    return await db
      .select()
      .from(postHistory)
      .where(
        and(
          eq(postHistory.postId, postId),
          // Content snapshots belong to version history, which has its own
          // endpoint; here they would bury the status changes in post bodies.
          ne(postHistory.action, VERSION_ACTION),
        ),
      )
      .orderBy(desc(postHistory.createdAt));
  }

  // ==========================================================================
  // BullMQ Scheduling Methods
  // ==========================================================================

  /**
   * Schedule a publish job for a post
   */
  private async schedulePublishJob(
    postId: string,
    scheduledAt: Date,
  ): Promise<string> {
    // Ensure scheduledAt is a Date object
    const scheduleDate =
      scheduledAt instanceof Date ? scheduledAt : new Date(scheduledAt);
    // assertNotInPast refuses a past time upstream, before any side effect. By
    // here the cancel and the row write have run, so a delay that went negative
    // while the request was in flight is clamped, never thrown: throwing would
    // leave the post with no job.
    const delay = Math.max(0, scheduleDate.getTime() - Date.now());

    this.logger.log(
      `Scheduling job for post ${postId}: scheduledAt=${scheduleDate.toISOString()}, delay=${delay}ms`,
    );

    const jobId = `post-${postId}-${Date.now()}`;

    const job = await this.publishingQueue.add(
      'publish-post',
      { postId },
      {
        delay,
        jobId,
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 5000,
        },
      },
    );

    // Update post with job ID
    await db
      .update(posts)
      .set({ jobId: job.id as string })
      .where(eq(posts.id, postId));

    this.logger.log(
      `Scheduled job ${job.id} for post ${postId} at ${scheduledAt.toISOString()}`,
    );

    return job.id as string;
  }

  /**
   * Cancel every delayed publish job a post may have. Two paths enqueue them:
   * PostService (id recorded in posts.job_id) and the composer
   * (`composer-publish-<id>`, which older rows never recorded). Removing only
   * one leaves the other to publish at the post's old time.
   */
  private async cancelPublishJobs(
    post: Pick<typeof posts.$inferSelect, 'id' | 'jobId'>,
  ): Promise<void> {
    const composerJobId = `composer-publish-${post.id}`;
    if (post.jobId) {
      await this.cancelScheduledJob(post.jobId);
    }
    if (post.jobId !== composerJobId) {
      await this.cancelScheduledJob(composerJobId);
    }
  }

  /**
   * Cancel a scheduled job
   */
  private async cancelScheduledJob(jobId: string): Promise<void> {
    try {
      const job = await this.publishingQueue.getJob(jobId);
      if (job) {
        await job.remove();
        this.logger.log(`Cancelled job ${jobId}`);
      }
    } catch (error) {
      this.logger.warn(`Failed to cancel job ${jobId}: ${error}`);
    }
  }

  /**
   * Get scheduled posts only — upcoming work, nothing that already ran.
   *
   * Kept scheduled-only for the chatbot's "list scheduled posts" tool, which
   * answers "what's coming up". The calendar uses `getCalendarPosts` below.
   */
  async getScheduledPosts(
    workspaceId: string,
    fromDate: Date,
    toDate: Date,
  ): Promise<(typeof posts.$inferSelect)[]> {
    return await db
      .select()
      .from(posts)
      .where(
        and(
          and(
            eq(posts.workspaceId, workspaceId),
            eq(posts.status, 'scheduled'),
            gte(posts.scheduledAt, fromDate),
            lte(posts.scheduledAt, toDate),
          ),
          livePosts(),
        ),
      )
      .orderBy(posts.scheduledAt);
  }

  /**
   * Every post that occupies a point in time, for the calendar view.
   *
   * Deliberately broader than `getScheduledPosts`: the calendar used to receive
   * `scheduled` only, which made it a forecast rather than a record — you could
   * not see what actually went out. The frontend was already built for the full
   * range (per-status colours, bar styling and a `?statuses=` filter) and simply
   * never received it.
   *
   * `draft` is excluded on purpose: a draft has no date, so it cannot be placed
   * on a grid. Drafts are listed separately in the calendar's own sidebar.
   *
   * Dates come from `COALESCE(published_at, scheduled_at)`, not `scheduled_at`
   * alone. A post published immediately has no `scheduled_at` at all — its time
   * lives only in `published_at` — so ranging on `scheduled_at` would have kept
   * every "post now" invisible even after the status filter was lifted. Where a
   * post was scheduled for one time and actually went out at another, the
   * calendar shows when it *happened*, which is what a record means.
   *
   * A post with neither timestamp falls out of the range comparison, which is
   * correct — it has no place on a calendar.
   */
  async getCalendarPosts(
    workspaceId: string,
    fromDate: Date,
    toDate: Date,
  ): Promise<(typeof posts.$inferSelect)[]> {
    return await db
      .select()
      .from(posts)
      .where(
        and(calendarRangeWhere(workspaceId, fromDate, toDate), livePosts()),
      )
      .orderBy(occurredAtSql);
  }

  /**
   * Get queue status for monitoring
   */
  async getQueueStatus() {
    const [waiting, active, delayed, completed, failed] = await Promise.all([
      this.publishingQueue.getWaitingCount(),
      this.publishingQueue.getActiveCount(),
      this.publishingQueue.getDelayedCount(),
      this.publishingQueue.getCompletedCount(),
      this.publishingQueue.getFailedCount(),
    ]);

    return {
      waiting,
      active,
      delayed,
      completed,
      failed,
    };
  }

  /**
   * Get rate limit status for all platforms
   */
  async getRateLimitStatus() {
    return await this.rateLimiterService.getAllRateLimitStatus();
  }

  /**
   * Get rate limit status for a specific platform
   */
  async getPlatformRateLimitStatus(platform: SupportedPlatform) {
    return await this.rateLimiterService.getPlatformRateLimitStatus(platform);
  }
}
