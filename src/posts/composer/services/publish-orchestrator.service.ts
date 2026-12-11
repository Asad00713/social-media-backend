import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { and, eq, ne } from 'drizzle-orm';
import { PayloadResolverService } from './payload-resolver.service';
import {
  ClassifiedPublishError,
  ComposerErrorMapperService,
} from './composer-error-mapper.service';
import { REMINDER_FAILURE_PREFIX } from '../../lib/post-failure';
import { PublisherFactory } from '../../publishers/publisher.factory';
import { PartialPublishError } from '../../publishers/base.publisher';
import { PostReminderService } from '../../services/post-reminder.service';
import { isReminderTarget, reminderContent } from '../../lib/reminder';
import { AnalyticsEventEmitter } from '../../../realtime/analytics-event-emitter.service';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import { posts } from '../../../drizzle/schema/posts.schema';
import {
  assertApprovedFor,
  assertPolicyAllowsDirectSend,
  carryApproval,
  effectiveMetadata,
  type ApprovableContent,
} from '../../lib/draft-approval';
import {
  ApprovalPolicyService,
  NO_AUTHOR_POLICY,
} from './approval-policy.service';
import { socialMediaChannels } from '../../../drizzle/schema/channels.schema';
import { channelSyncState } from '../../../drizzle/schema/channel-sync-state.schema';
import type {
  BaseContent,
  ChannelTarget,
  Draft,
  PlatformOverrides,
  PublishStatus,
  ScheduleConfig,
} from '../types/draft.types';
import { resolveOrganise, type OrganiseInput } from '../lib/draft-organise';
import { PostLabelsService } from '../../../labels/post-labels.service';
import { assertNoOpenBlanks } from '../lib/template-blanks';
import { warningsField } from '../../lib/publish-warnings';
import { livePosts } from '../../soft-delete/soft-delete';

export const CHANNEL_CREDENTIALS_LOOKUP = 'CHANNEL_CREDENTIALS_LOOKUP';

export interface ChannelCredentialsLookup {
  getCredentials(
    workspaceId: string,
    channelId: string,
  ): Promise<{
    accessToken: string;
    platformAccountId: string;
    channelMetadata: Record<string, any>;
  }>;
}

export interface InlinePublishInput {
  draftId: string;
  base: BaseContent;
  perPlatform?: PlatformOverrides;
  channels: ChannelTarget[];
  schedule?: ScheduleConfig;
  retryChannelIds?: string[];
  campaignId?: string | null;
  labels?: string[];
}

export interface PublishResultSummary {
  draftStatus: 'published' | 'partial_success' | 'failed';
  channels: ChannelTarget[];
  postId: string;
}

/** The shared metadata a "Publish now" row stores, before its filing keys. */
function publishNowMetadata(draft: Draft): Record<string, unknown> {
  return {
    hashtags: draft.base.hashtags,
    mentions: draft.base.mentions,
    linkPreview: draft.base.linkPreview,
    schedule: draft.schedule,
  };
}

/**
 * Publishes (or retries publishing) a draft that lives entirely in the
 * browser. We never store an in-progress draft on the server — the row in
 * the `posts` table is created (or updated) only when the user clicks
 * Publish. Retries operate on the existing posts row identified by
 * `draftId` (the client-generated UUID, persisted in posts.id).
 */
@Injectable()
export class PublishOrchestratorService {
  private readonly logger = new Logger(PublishOrchestratorService.name);

  constructor(
    private readonly resolver: PayloadResolverService,
    private readonly errorMapper: ComposerErrorMapperService,
    private readonly publisherFactory: PublisherFactory,
    private readonly emitter: AnalyticsEventEmitter,
    @Inject(CHANNEL_CREDENTIALS_LOOKUP)
    private readonly credentials: ChannelCredentialsLookup,
    @Inject(DRIZZLE) private readonly db: any,
    private readonly reminders: PostReminderService,
    // Not @Optional: the module must provide it. Optional in the type only so
    // a unit test that never touches labels can leave it out.
    private readonly postLabels?: PostLabelsService,
    // Not @Optional either; optional in the type for the same reason.
    private readonly approvalPolicy?: ApprovalPolicyService,
  ) {}

  async publishInline(
    workspaceId: string,
    userId: string,
    rawInput: InlinePublishInput,
  ): Promise<PublishResultSummary> {
    if (!rawInput.channels?.length) {
      throw new BadRequestException('Draft has no channels selected');
    }

    // Items an earlier attempt already published (one Pin per image). The
    // client's copy of the channels does not carry them, and the upsert
    // below overwrites the stored targets with that copy - so they are read
    // FIRST and put back on each channel, or a retry (or a second Publish
    // after a failure) would post those Pins again.
    //
    // The same goes for a published channel's warnings: a retry of ANOTHER
    // channel must not wipe the "published with issues" note off this one.
    // A channel that is published again starts clean (`next` below).
    const stored = await this.loadStoredTargetState(
      workspaceId,
      rawInput.draftId,
    );
    const input: InlinePublishInput = {
      ...rawInput,
      channels: rawInput.channels.map((c) => {
        const kept = stored.get(c.channelId);
        if (!kept) return c;
        return {
          ...c,
          ...(!c.itemResults?.length && kept.itemResults
            ? { itemResults: kept.itemResults }
            : {}),
          ...(!c.warnings?.length && kept.warnings
            ? { warnings: kept.warnings }
            : {}),
        };
      }),
    };

    const isRetry = Boolean(input.retryChannelIds?.length);
    const targets = isRetry
      ? input.channels.filter((c) =>
          input.retryChannelIds!.includes(c.channelId),
        )
      : input.channels;

    if (isRetry && targets.length === 0) {
      throw new BadRequestException(
        'None of the specified channelIds match draft channels',
      );
    }

    // A template's {{blank}} never goes out: refused before the row is
    // touched or anything is sent. Only what these targets would publish is
    // read, so a leftover in another platform's fields never blocks this.
    assertNoOpenBlanks({
      base: input.base,
      perPlatform: input.perPlatform as Record<string, unknown> | undefined,
      platforms: targets.map((c) => c.platform),
    });

    // Build the in-memory Draft object used by the resolver. We don't
    // need a DB row for resolution — just the structure.
    const now = new Date().toISOString();
    const draft: Draft = {
      id: input.draftId,
      workspaceId,
      createdById: userId,
      status: 'publishing',
      base: input.base,
      perPlatform: input.perPlatform ?? {},
      channels: input.channels,
      schedule: input.schedule ?? { mode: 'now' },
      createdAt: now,
      updatedAt: now,
    };

    // "Needs approval": refused before the row is touched unless an approval
    // covers exactly this content.
    const carried = await this.approvalFor(workspaceId, draft);

    // Upsert the posts row. On first publish this inserts; on retry the
    // row already exists with the same id (client UUID) and we update it.
    await this.upsertPostsRow(workspaceId, userId, draft, carried, {
      campaignId: input.campaignId,
      labels: input.labels,
    });

    this.emitter.emit(workspaceId, 'composer.draft.status.changed', {
      workspaceId,
      draftId: draft.id,
      status: 'publishing',
      updatedAt: now,
    });

    const updatedMap = new Map<string, ChannelTarget>();
    for (const c of input.channels) updatedMap.set(c.channelId, c);

    for (const target of targets) {
      const next: ChannelTarget = {
        ...target,
        publishStatus: 'publishing',
        attemptedAt: new Date().toISOString(),
        retryCount: isRetry ? target.retryCount + 1 : target.retryCount,
        errorCode: undefined,
        errorMessage: undefined,
        // A re-publish reports its own warnings, never the last attempt's.
        warnings: undefined,
      };
      updatedMap.set(target.channelId, next);
      await this.persistChannels(workspaceId, draft.id, updatedMap);
      this.emitState(workspaceId, draft.id, next);

      try {
        // "Publish: Remind me": nothing goes to the platform; the person is
        // notified now with everything copied. Not a proof the token works,
        // so the channel is not healed.
        if (isReminderTarget(target.platform, draft.perPlatform)) {
          try {
            await this.reminders.send({
              userId,
              workspaceId,
              postId: draft.id,
              channelId: target.channelId,
              content: reminderContent(target.platform, {
                content: draft.base.text,
                mediaItems: draft.base.mediaItems,
                platformContent: draft.perPlatform as Record<string, any>,
              }),
            });
          } catch (sendErr) {
            // Our own notification failed, not the platform: it carries its
            // code past the platform classifier.
            throw new ClassifiedPublishError(
              `${REMINDER_FAILURE_PREFIX}: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
              'reminder_failed',
            );
          }
          const reminded: ChannelTarget = {
            ...next,
            publishStatus: 'published',
            reminderSentAt: new Date().toISOString(),
            publishedAt: new Date().toISOString(),
          };
          updatedMap.set(target.channelId, reminded);
          await this.persistChannels(workspaceId, draft.id, updatedMap);
          this.emitState(workspaceId, draft.id, reminded);
          continue;
        }

        const payload = this.resolver.resolve(
          { ...draft, channels: input.channels },
          target,
        );
        const creds = await this.credentials.getCredentials(
          workspaceId,
          target.channelId,
        );
        const publisher = this.publisherFactory.getPublisher(target.platform);

        const result = await publisher.publish({
          content: payload.text,
          mediaItems: payload.mediaItems as any,
          metadata: payload.platformSpecific,
          accessToken: creds.accessToken,
          platformAccountId: creds.platformAccountId,
          channelMetadata: creds.channelMetadata,
          channelId: Number(target.channelId),
          ...(target.itemResults?.length
            ? { previousItemResults: target.itemResults }
            : {}),
        });

        const ok: ChannelTarget = {
          ...next,
          publishStatus: 'published',
          platformPostId: result.platformPostId,
          platformPostUrl: result.platformPostUrl,
          publishedAt: new Date().toISOString(),
          ...(result.itemResults?.length
            ? { itemResults: result.itemResults }
            : {}),
          // Soft steps that failed after the post went live (first comment,
          // cover, alt text...): kept, so the post reads "published with
          // issues" instead of silently missing a setting.
          ...warningsField(result.metadata),
        };
        updatedMap.set(target.channelId, ok);
        await this.persistChannels(workspaceId, draft.id, updatedMap);
        this.emitState(workspaceId, draft.id, ok);

        // Empirical heal: a successful publish proves the channel token
        // works, so reset any stale "expired" / "error" connectionStatus
        // that the analytics layer may have mis-classified. Trust real
        // outcomes over inferred sync failures.
        await this.healChannelStatus(target.channelId);
      } catch (err) {
        const classified = this.errorMapper.classify(err);
        const failed: ChannelTarget = {
          ...next,
          publishStatus: 'failed',
          errorCode: classified.code,
          errorMessage: err instanceof Error ? err.message : String(err),
          // Part of the post is live: keep what went out, so the retry
          // resumes after it rather than publishing it twice.
          ...(err instanceof PartialPublishError
            ? { itemResults: err.itemResults }
            : {}),
        };
        updatedMap.set(target.channelId, failed);
        await this.persistChannels(workspaceId, draft.id, updatedMap);
        this.emitState(workspaceId, draft.id, failed);
        this.logger.warn(
          `Channel ${target.channelId} (${target.platform}) failed: ${failed.errorMessage}`,
        );
      }
    }

    const finalChannels = Array.from(updatedMap.values());
    const draftStatus = this.computeDraftStatus(finalChannels);
    // Legacy posts.status enum is the source of truth: ('draft' | 'scheduled'
    // | 'publishing' | 'published' | 'failed' | 'partially_published'). Map
    // our composer naming to legacy.
    const dbStatus =
      draftStatus === 'published'
        ? 'published'
        : draftStatus === 'partial_success'
          ? 'partially_published'
          : 'failed';
    const anySuccess = finalChannels.some(
      (c) => c.publishStatus === 'published',
    );

    await this.updateDraftStatus(workspaceId, draft.id, dbStatus, anySuccess);
    this.emitter.emit(workspaceId, 'composer.draft.status.changed', {
      workspaceId,
      draftId: draft.id,
      status: draftStatus,
      updatedAt: new Date().toISOString(),
    });

    // Labels once the publish is done ("absent keeps, present sets"; null =
    // none), so a label failure never strands the post in 'publishing'.
    if (input.labels !== undefined) {
      await this.setLabelsAfter(workspaceId, draft.id, input.labels);
    }

    return { draftStatus, channels: finalChannels, postId: draft.id };
  }

  /**
   * Labels on a post that is already scheduled or published. Best-effort: the
   * post and its job (or publish) are done by now, so a label failure must not
   * turn them into a 500 the client would retry. Logged, never thrown.
   */
  private async setLabelsAfter(
    workspaceId: string,
    postId: string,
    labels: string[] | null,
  ): Promise<void> {
    try {
      await this.postLabels?.setForPost(workspaceId, postId, labels ?? []);
    } catch (error) {
      this.logger.warn(
        `Labels not saved on post ${postId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * The per-item results and warnings stored on this draft's targets, by
   * channel id.
   *
   * Degrades to "none" if the row cannot be read: a fresh draft has no row,
   * and a read failure must not block a publish - it only means a resumed
   * multi-item post could repeat items, which is what happened before.
   */
  private async loadStoredTargetState(
    workspaceId: string,
    draftId: string,
  ): Promise<Map<string, Pick<ChannelTarget, 'itemResults' | 'warnings'>>> {
    const stored = new Map<
      string,
      Pick<ChannelTarget, 'itemResults' | 'warnings'>
    >();
    try {
      const rows = (await this.db
        .select({ targets: posts.targets })
        .from(posts)
        .where(
          and(
            eq(posts.id, draftId),
            eq(posts.workspaceId, workspaceId),
            livePosts(),
          ),
        )
        .limit(1)) as { targets: unknown }[];
      const targets = Array.isArray(rows?.[0]?.targets)
        ? (rows[0].targets as ChannelTarget[])
        : [];
      for (const t of targets) {
        if (!t?.channelId) continue;
        const items =
          Array.isArray(t.itemResults) && t.itemResults.length
            ? t.itemResults
            : undefined;
        const warnings =
          Array.isArray(t.warnings) && t.warnings.length
            ? t.warnings
            : undefined;
        if (items || warnings) {
          stored.set(t.channelId, {
            ...(items ? { itemResults: items } : {}),
            ...(warnings ? { warnings } : {}),
          });
        }
      }
    } catch (err) {
      this.logger.warn(
        `Could not read stored target state for draft ${draftId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return stored;
  }

  private emitState(
    workspaceId: string,
    draftId: string,
    target: ChannelTarget,
  ): void {
    this.emitter.emit(workspaceId, 'composer.publish.state.changed', {
      workspaceId,
      draftId,
      channelId: target.channelId,
      platform: target.platform,
      status: target.publishStatus,
      platformPostId: target.platformPostId,
      platformPostUrl: target.platformPostUrl,
      errorCode: target.errorCode,
      errorMessage: target.errorMessage,
      ...(target.warnings?.length ? { warnings: target.warnings } : {}),
      attemptedAt: target.attemptedAt ?? new Date().toISOString(),
      retryCount: target.retryCount,
    });
  }

  /**
   * Throws unless the stored draft needs no approval or has one for exactly
   * this content; returns the `approval` key to keep on the row. A post by
   * someone the workspace approval policy covers (`draft.createdById` is the
   * caller) must carry an approval request at all.
   */
  private async approvalFor(
    workspaceId: string,
    draft: Draft,
  ): Promise<Record<string, unknown>> {
    const [existing] = await this.db
      .select({ metadata: posts.metadata })
      .from(posts)
      .where(
        and(
          eq(posts.id, draft.id),
          eq(posts.workspaceId, workspaceId),
          livePosts(),
        ),
      )
      .limit(1);
    const outgoing: ApprovableContent = {
      content: draft.base.text,
      mediaItems: draft.base.mediaItems,
      platformContent: draft.perPlatform,
      targets: draft.channels,
      // The publisher-read keys upsertPostsRow stores (filing keys never
      // count, see NON_VOIDING_METADATA_KEYS).
      metadata: publishNowMetadata(draft),
    };
    // One read of the author's policy serves both checks. Under `none` the
    // stored approval is inert: not refused against, and not carried, so
    // the row this publish writes drops it.
    const { policy, covers } =
      (await this.approvalPolicy?.forAuthor(workspaceId, draft.createdById)) ??
      NO_AUTHOR_POLICY;
    const stored = effectiveMetadata(
      policy,
      (existing as { metadata: unknown } | undefined)?.metadata,
    );
    assertPolicyAllowsDirectSend(covers, stored);
    assertApprovedFor(stored, outgoing);
    return carryApproval(stored, outgoing);
  }

  private async upsertPostsRow(
    workspaceId: string,
    userId: string,
    draft: Draft,
    carried: Record<string, unknown> = {},
    organise: OrganiseInput = {},
  ): Promise<void> {
    // The stored filing, so a publish that does not send a campaign keeps it
    // rather than wiping it with the rest of the metadata.
    const [existing] = await this.db
      .select({ metadata: posts.metadata })
      .from(posts)
      .where(
        and(
          eq(posts.id, draft.id),
          eq(posts.workspaceId, workspaceId),
          livePosts(),
        ),
      )
      .limit(1);

    // Project to legacy PostTarget shape (with `status` field).
    const legacyTargets = draft.channels.map((c) => ({
      ...c,
      status: 'publishing',
    }));

    const metadata = {
      ...publishNowMetadata(draft),
      ...(await resolveOrganise(
        this.db,
        workspaceId,
        existing?.metadata,
        organise,
      )),
      ...carried,
    };

    // True upsert. Handles three scenarios:
    //   1) Fresh publish — row doesn't exist → INSERT
    //   2) Retry after partial_success — row exists → UPDATE the channel state
    //   3) Re-publish after a failed first attempt (validation, auth, etc.) —
    //      row exists with status='failed'; user fixed input and clicked
    //      Publish again. Without ON CONFLICT this throws unique-key on
    //      posts_pkey because we use the client-generated UUID as primary key.
    await this.db
      .insert(posts)
      .values({
        id: draft.id,
        workspaceId,
        createdById: userId,
        content: draft.base.text,
        mediaItems: draft.base.mediaItems as any,
        targets: legacyTargets as any,
        status: 'publishing',
        publishedAt: null,
        platformContent: draft.perPlatform as any,
        metadata: metadata as any,
      })
      .onConflictDoUpdate({
        target: posts.id,
        set: {
          content: draft.base.text,
          mediaItems: draft.base.mediaItems as any,
          targets: legacyTargets as any,
          status: 'publishing',
          publishedAt: null,
          platformContent: draft.perPlatform as any,
          metadata: metadata as any,
          updatedAt: new Date(),
          lastError: null,
        },
      });
  }

  private async persistChannels(
    workspaceId: string,
    draftId: string,
    map: Map<string, ChannelTarget>,
  ): Promise<void> {
    // Project to the legacy PostTarget shape that the analytics layer
    // and existing tooling (post-publish.processor, channel-detail page)
    // already understand. The legacy contract uses `status`, not
    // `publishStatus`. We mirror the value so both new composer code and
    // the legacy analytics query (which does `targets @> [{status:'published'}]`)
    // see the same truth.
    const targets = Array.from(map.values()).map((t) => ({
      ...t,
      status:
        t.publishStatus === 'published'
          ? 'published'
          : t.publishStatus === 'failed'
            ? 'failed'
            : t.publishStatus === 'publishing'
              ? 'publishing'
              : 'draft',
    }));
    await this.db
      .update(posts)
      .set({ targets: targets as any, updatedAt: new Date() })
      .where(and(eq(posts.id, draftId), eq(posts.workspaceId, workspaceId)));
  }

  /**
   * Resets a channel to a healthy state after a confirmed-working publish.
   * Idempotent: noop if the channel is already 'connected'. Clears stale
   * lastError and zeroes the consecutive-failure counter so the analytics
   * watchdog doesn't immediately re-flip the channel on the next sync.
   */
  private async healChannelStatus(channelIdStr: string): Promise<void> {
    const numericId = Number(channelIdStr);
    if (!Number.isFinite(numericId)) return;

    try {
      await this.db
        .update(socialMediaChannels)
        .set({
          connectionStatus: 'connected',
          lastError: null,
        })
        // Never a disconnected one: it comes back only by undo or reconnect.
        .where(
          and(
            eq(socialMediaChannels.id, numericId),
            ne(socialMediaChannels.connectionStatus, 'disconnected'),
          ),
        );

      await this.db
        .update(channelSyncState)
        .set({ consecutiveFailures: 0 })
        .where(eq(channelSyncState.channelId, numericId));
    } catch (err) {
      // Don't let healing failures break the publish flow.
      this.logger.warn(
        `healChannelStatus failed for channel ${channelIdStr}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async updateDraftStatus(
    workspaceId: string,
    draftId: string,
    status: string,
    setPublishedAt = false,
  ): Promise<void> {
    // published_at is the column the analytics layer filters on. Set it
    // when at least one channel published successfully — analytics queries
    // (`published_at BETWEEN start AND end`) won't see the row otherwise.
    const patch: Record<string, unknown> = {
      status: status as any,
      updatedAt: new Date(),
    };
    if (setPublishedAt) patch.publishedAt = new Date();

    await this.db
      .update(posts)
      .set(patch)
      .where(and(eq(posts.id, draftId), eq(posts.workspaceId, workspaceId)));
  }

  private computeDraftStatus(
    channels: ChannelTarget[],
  ): 'published' | 'partial_success' | 'failed' {
    const statuses: PublishStatus[] = channels.map((c) => c.publishStatus);
    const allPublished = statuses.every((s) => s === 'published');
    const anyPublished = statuses.some((s) => s === 'published');
    if (allPublished) return 'published';
    if (anyPublished) return 'partial_success';
    return 'failed';
  }
}
