import {
  Controller,
  Get,
  Post,
  Query,
  Body,
  HttpCode,
  HttpStatus,
  HttpException,
  Inject,
  Logger,
  Param,
  Req,
  Res,
  Headers,
  forwardRef,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import type { Request as ExpressRequest, Response } from 'express';
import {
  verifySlackSignature,
  verifyMetaSignature,
} from '../common/utils/webhook-signature.util';
import {
  isValidMetaDelivery,
  type MetaWebhookSource,
} from './utils/meta-webhook-secrets';
import { verifyTelegramWebhookSecret } from './utils/telegram-webhook-secret.util';
import { secureCompare } from '../common/utils/encryption.util';
import {
  parseWhatsAppMessages,
  parseWhatsAppStatuses,
} from './services/whatsapp-webhook.util';
import {
  dedupById,
  telegramUpdateDedup,
  whatsappChangeDedup,
  whatsappDeliveryDedup,
} from './utils/webhook-dedup.util';
import {
  hasIngestableField,
  parseWhatsAppTemplateWebhook,
} from './services/whatsapp-template.util';
import {
  dedupKeysOf,
  splitWhatsAppChanges,
  WHATSAPP_INGEST_JOB,
  type WhatsAppChange,
} from './services/whatsapp-coexistence-webhook.util';
import { InboxService } from '../inbox/inbox.service';
import {
  campaignSignalKeys,
  hasCampaignSignals,
} from '../whatsapp-campaigns/lib/campaign-signals';
import { TemplateWebhooksService } from '../whatsapp-templates/template-webhooks.service';
import { WhatsAppDeliveryStatusService } from '../inbox/services/whatsapp-delivery-status.service';
import {
  InboxReactionsService,
  OUR_REACTION_KEY,
} from '../inbox/services/inbox-reactions.service';
import { AvatarRehostService } from '../inbox/services/avatar-rehost.service';
import { metaReactionOf } from './utils/meta-reaction.util';
import {
  MetaDmMediaService,
  metaWebhookAttachments,
} from '../inbox/services/meta-dm-media.service';
import { FacebookService } from './services/facebook.service';
import { InstagramService } from './services/instagram.service';
import { ChannelService } from './services/channel.service';
import type { SupportedPlatform } from '../drizzle/schema/channels.schema';
import { QUEUES } from '../queue/queue.module';

/**
 * Webhooks Controller — receives push events from social platforms.
 *
 * Public (no JWT auth) since events come from external services. Webhook
 * authenticity is verified per-platform:
 *   - Meta (FB/IG/Threads): hub.verify_token on registration; POSTs are
 *     verified with X-Hub-Signature-256 against the endpoint's app secret(s);
 *     unsigned or mis-signed POSTs get 401.
 *
 * Registered in `InboxModule` (not ChannelsModule) so it can inject
 * InboxService without a circular dep.
 */
/** Rejected-delivery warnings are logged at most this often per source. */
const REJECT_WARN_INTERVAL_MS = 60_000;

@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  private readonly META_VERIFY_TOKEN =
    process.env.META_WEBHOOK_VERIFY_TOKEN ?? '';

  private readonly META_APP_SECRET = process.env.META_APP_SECRET || '';

  private readonly SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET!;

  constructor(
    private readonly inbox: InboxService,
    private readonly facebookService: FacebookService,
    private readonly instagramService: InstagramService,
    private readonly channelService: ChannelService,
    @InjectQueue(QUEUES.LEAD_INTAKE) private readonly leadIntakeQueue: Queue,
    @InjectQueue(QUEUES.SLACK_INGEST) private readonly slackQueue: Queue,
    @InjectQueue(QUEUES.TELEGRAM_INGEST) private readonly telegramQueue: Queue,
    @InjectQueue(QUEUES.WHATSAPP_INGEST)
    private readonly whatsappIngestQueue: Queue,
    @InjectQueue(QUEUES.WHATSAPP_HISTORY)
    private readonly whatsappHistoryQueue: Queue,
    @InjectQueue(QUEUES.WHATSAPP_CAMPAIGN_SIGNALS)
    private readonly campaignSignalsQueue: Queue,
    @InjectQueue(QUEUES.MAESTRO_BRIDGE)
    private readonly maestroBridgeQueue: Queue,
    // WhatsAppTemplatesModule -> ChannelsModule -> (forwardRef) InboxModule,
    // and this controller lives in InboxModule -> forwardRef on both sides.
    @Inject(forwardRef(() => TemplateWebhooksService))
    private readonly templateWebhooks: TemplateWebhooksService,
    private readonly deliveryStatuses: WhatsAppDeliveryStatusService,
    private readonly metaDmMedia: MetaDmMediaService,
    private readonly reactions: InboxReactionsService,
    private readonly avatars: AvatarRehostService,
  ) {}

  // ==========================================================================
  // Meta (Facebook / Instagram / Threads) — verification challenges
  // ==========================================================================

  @Get('instagram')
  @HttpCode(HttpStatus.OK)
  verifyInstagramWebhook(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    return this.respondToVerify('instagram', mode, token, challenge, res);
  }

  @Get('facebook')
  @HttpCode(HttpStatus.OK)
  verifyFacebookWebhook(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    return this.respondToVerify('facebook', mode, token, challenge, res);
  }

  @Get('threads')
  @HttpCode(HttpStatus.OK)
  verifyThreadsWebhook(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    return this.respondToVerify('threads', mode, token, challenge, res);
  }

  @Get('whatsapp')
  @HttpCode(HttpStatus.OK)
  verifyWhatsAppWebhook(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    return this.respondToVerify('whatsapp', mode, token, challenge, res);
  }

  private respondToVerify(
    source: string,
    mode: string,
    token: string,
    challenge: string,
    res: Response,
  ) {
    this.logger.log(
      `${source} webhook verification: mode=${mode}, token=${token ? 'present' : 'missing'}`,
    );
    if (
      this.META_VERIFY_TOKEN &&
      mode === 'subscribe' &&
      token === this.META_VERIFY_TOKEN
    ) {
      this.logger.log(`${source} webhook verified successfully`);
      return res.status(200).send(challenge);
    }
    this.logger.warn(`${source} webhook verification failed`);
    return res.status(403).send('Verification failed');
  }

  // ==========================================================================
  // Meta — event delivery
  // ==========================================================================

  /** Unauthenticated callers can POST at will, so log a reject at most once per source per minute. */
  private readonly lastRejectWarnAt = new Map<string, number>();

  private warnRejectedDelivery(source: MetaWebhookSource): void {
    const now = Date.now();
    const last = this.lastRejectWarnAt.get(source);
    if (last !== undefined && now - last < REJECT_WARN_INTERVAL_MS) return;
    this.lastRejectWarnAt.set(source, now);
    this.logger.warn(`${source} webhook signature verification failed`);
  }

  private isSignedMetaDelivery(
    source: MetaWebhookSource,
    req: ExpressRequest,
  ): boolean {
    const ok = isValidMetaDelivery(
      source,
      req.headers['x-hub-signature-256'] as string | undefined,
      (req as ExpressRequest & { rawBody?: Buffer }).rawBody,
    );
    if (!ok) this.warnRejectedDelivery(source);
    return ok;
  }

  @Post('instagram')
  @HttpCode(HttpStatus.OK)
  async handleInstagramWebhook(
    @Req() req: ExpressRequest,
    @Res() res: Response,
  ) {
    if (!this.isSignedMetaDelivery('instagram', req)) {
      return res.status(401).send('invalid signature');
    }
    // Meta requires a fast 200; everything heavy happens async.
    res.status(200).send('EVENT_RECEIVED');
    try {
      await this.processMetaWebhook(req.body, 'instagram');
    } catch (error) {
      this.logger.error('Error processing Instagram webhook:', error);
    }
  }

  @Post('facebook')
  @HttpCode(HttpStatus.OK)
  async handleFacebookWebhook(
    @Req() req: ExpressRequest,
    @Res() res: Response,
  ) {
    if (!this.isSignedMetaDelivery('facebook', req)) {
      return res.status(401).send('invalid signature');
    }
    res.status(200).send('EVENT_RECEIVED');
    try {
      await this.processMetaWebhook(req.body, 'facebook');
    } catch (error) {
      this.logger.error('Error processing Facebook webhook:', error);
    }
  }

  @Post('threads')
  @HttpCode(HttpStatus.OK)
  async handleThreadsWebhook(@Req() req: ExpressRequest, @Res() res: Response) {
    if (!this.isSignedMetaDelivery('threads', req)) {
      return res.status(401).send('invalid signature');
    }
    res.status(200).send('EVENT_RECEIVED');
    try {
      // Threads uses its OWN flat payload shape — NOT the FB/IG
      // `{ object, entry[].changes[] }` — so it needs a dedicated parser.
      await this.processThreadsWebhook(req.body);
    } catch (error) {
      this.logger.error('Error processing Threads webhook:', error);
    }
  }

  @Post('whatsapp')
  @HttpCode(HttpStatus.OK)
  async handleWhatsAppWebhook(
    @Req() req: ExpressRequest,
    @Res() res: Response,
  ) {
    const sig = req.headers['x-hub-signature-256'] as string | undefined;
    const raw = (req as any).rawBody as Buffer | undefined;
    const ok =
      !!this.META_APP_SECRET &&
      !!raw &&
      verifyMetaSignature({
        appSecret: this.META_APP_SECRET,
        signatureHeader: sig,
        rawBody: raw,
      });
    if (!ok) {
      this.logger.warn('WhatsApp webhook signature verification failed');
      return res.status(401).send('invalid signature');
    }
    // ACK fast, then process async.
    res.status(200).send('EVENT_RECEIVED');
    // Ingest first: once the ACK is out, Meta will not resend, so the
    // enqueue must not wait behind template DB work that may stall.
    await this.enqueueWhatsAppChanges(req.body);
    await this.enqueueCampaignSignals(req.body);
    // Then the template fields; one payload can carry several fields, so this
    // never throws (spec 5.12).
    await this.applyWhatsAppTemplateUpdates(req.body);
    // Last: delivery receipts (sent/delivered/read/failed of OUR messages).
    // They ride on the `messages` field but are neither messages nor template
    // updates, and no branch above returns for them, so a statuses-only
    // payload always gets here. Never throws.
    await this.applyWhatsAppDeliveryStatuses(req.body);
  }

  /**
   * Receipts, replies and limits, for WhatsApp campaigns. Only through the
   * queue: that module imports this one. Never throws.
   */
  private async enqueueCampaignSignals(payload: unknown): Promise<void> {
    try {
      if (!hasCampaignSignals(payload)) return;
      await this.campaignSignalsQueue.add(
        'webhook',
        { payload },
        {
          // About ten minutes: Meta sends a receipt only once.
          attempts: 8,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: true,
          removeOnFail: 100,
          ...whatsappChangeDedup('campaigns', campaignSignalKeys(payload)),
        },
      );
    } catch (err) {
      this.logger.error(
        `WhatsApp campaign signals enqueue failed: ${err instanceof Error ? err.name : typeof err}`,
      );
    }
  }

  /**
   * Hands every change the inbox ingests (`messages` and the coexistence
   * fields) to a queue, one job per change so each is deduplicated and retried
   * on its own. A `messages` change for the dedicated Maestro number goes to
   * the Maestro bridge instead; the other fields of that number belong to
   * nobody here and are dropped. The divert keys only on the change's own
   * `phone_number_id`, so a delivery that mixes numbers still sends the
   * other number's changes to the inbox. Never throws.
   */
  private async enqueueWhatsAppChanges(body: unknown): Promise<void> {
    if (!hasIngestableField(body)) return;
    try {
      // One Meta app = one webhook URL. A `messages` change for the dedicated
      // Maestro number is diverted to the bridge so a single callback URL can
      // serve both.
      const maestroPnid = process.env.MAESTRO_WHATSAPP_PHONE_NUMBER_ID;
      const forInbox: WhatsAppChange[] = [];
      const forMaestro: WhatsAppChange[] = [];
      for (const change of splitWhatsAppChanges(body)) {
        if (!!maestroPnid && change.phoneNumberId === maestroPnid) {
          if (change.field === 'messages') forMaestro.push(change);
          else {
            this.logger.debug(
              `Dropping WhatsApp ${change.field} change for the Maestro number`,
            );
          }
          continue;
        }
        forInbox.push(change);
      }
      if (forMaestro.length > 0) {
        // Keyed on the message ids so a replayed delivery does not make
        // Maestro answer the same message twice - real token spend, and the
        // person receives the reply again. `removeOnComplete` frees a
        // `jobId`, so dedup has to be the TTL'd kind. See webhook-dedup.util.
        await this.maestroBridgeQueue.add(
          'whatsapp-update',
          { channel: 'whatsapp', payload: body },
          {
            removeOnComplete: true,
            removeOnFail: 100,
            attempts: 2,
            ...whatsappDeliveryDedup(
              parseWhatsAppMessages(body)
                .filter((m) => m.phoneNumberId === maestroPnid)
                .map((m) => m.messageId),
            ),
          },
        );
      }
      // One failing add must not cost the changes after it.
      for (const change of forInbox) {
        try {
          // History has a queue of its own: one import is thousands of rows
          // plus serial media downloads, and on the shared queue it held up
          // every tenant's live messages behind it. Messages, echoes, contacts
          // and account updates stay together: their order matters.
          const queue =
            change.field === 'history'
              ? this.whatsappHistoryQueue
              : this.whatsappIngestQueue;
          // The ingest is idempotent on its own keys; the dedup stops a replay
          // redoing the work. The field and every id are in the key, so the
          // same wamid on two fields stays two jobs. The dedup is the TTL'd
          // kind, so completed jobs are not kept: a history payload is
          // megabytes, and Redis would hold every one of them.
          await queue.add(
            WHATSAPP_INGEST_JOB[change.field],
            { payload: change.payload },
            {
              attempts: 3,
              backoff: { type: 'exponential', delay: 5000 },
              removeOnComplete: true,
              removeOnFail: 100,
              ...whatsappChangeDedup(change.field, dedupKeysOf(change)),
            },
          );
        } catch (err) {
          this.logger.error(
            `WhatsApp ${change.field} enqueue failed: ${(err as Error).message}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(
        `WhatsApp webhook enqueue failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Delivery receipts of a WhatsApp delivery. Its own try/catch: a parse or
   * database failure is logged and never leaves the webhook.
   */
  private async applyWhatsAppDeliveryStatuses(payload: unknown): Promise<void> {
    try {
      const statuses = parseWhatsAppStatuses(payload);
      if (statuses.length > 0) await this.deliveryStatuses.apply(statuses);
    } catch (err) {
      this.logger.error(
        `WhatsApp delivery status update failed: ${err instanceof Error ? err.name : typeof err}`,
      );
    }
  }

  /**
   * Every template field of a WhatsApp delivery, each kind isolated: a
   * failure is logged and the next kind (and the message ingest) still runs.
   */
  private async applyWhatsAppTemplateUpdates(payload: unknown): Promise<void> {
    let batch: ReturnType<typeof parseWhatsAppTemplateWebhook>;
    try {
      batch = parseWhatsAppTemplateWebhook(payload);
    } catch (err) {
      this.logger.error(
        `WhatsApp template webhook could not be read: ${err instanceof Error ? err.name : typeof err}`,
      );
      return;
    }
    const kinds = [
      [
        'status',
        batch.status.length,
        () => this.templateWebhooks.applyStatus(batch.status),
      ],
      [
        'quality',
        batch.quality.length,
        () => this.templateWebhooks.applyQuality(batch.quality),
      ],
      [
        'category',
        batch.category.length,
        () => this.templateWebhooks.applyCategory(batch.category),
      ],
      [
        'components',
        batch.components.length,
        () => this.templateWebhooks.applyComponents(batch.components),
      ],
    ] as const;
    for (const [kind, count, apply] of kinds) {
      if (count === 0) continue;
      try {
        await apply();
      } catch (err) {
        this.logger.error(
          `WhatsApp template ${kind} update failed: ${err instanceof Error ? err.name : typeof err}`,
        );
      }
    }
  }

  // ==========================================================================
  // Dispatch
  // ==========================================================================

  private async processMetaWebhook(
    payload: any,
    source: 'instagram' | 'facebook' | 'threads',
  ): Promise<void> {
    // Diagnostic top-level log — emits once per webhook delivery so we can see
    // what Meta is actually sending us. Use to debug missing events.
    this.logger.log(
      `${source} webhook payload received: object=${payload?.object} entries=${(payload?.entry ?? []).length}`,
    );

    const entries = payload?.entry ?? [];
    for (const entry of entries) {
      const accountId = entry.id as string;
      const eventTime = entry.time
        ? new Date(Number(entry.time) * 1000)
        : new Date();

      // Phase 2.1 — DM events arrive on `entry.messaging[]` (not `entry.changes[]`).
      // FB Messenger and IG Direct both use this shape. Threads has no DM API.
      const messagingEvents = entry.messaging ?? [];
      this.logger.log(
        `${source} entry: id=${accountId} messaging=${messagingEvents.length} changes=${(entry.changes ?? []).length}`,
      );
      if (messagingEvents.length > 0 && source !== 'threads') {
        for (const event of messagingEvents) {
          // Log the raw event so we can see exact payload shape from IG.
          this.logger.log(
            `${source} messaging event: ${JSON.stringify(event).slice(0, 500)}`,
          );
          try {
            await this.ingestMetaMessagingEvent(
              source,
              accountId,
              event,
              eventTime,
            );
          } catch (err) {
            this.logger.error(
              `${source} DM webhook handler failed: ${(err as Error).message}`,
            );
          }
        }
      }

      const changes = entry.changes ?? [];
      for (const change of changes) {
        const field = change.field as string;
        const value = change.value ?? {};

        this.logger.log(
          `${source} webhook — account=${accountId} field=${field}`,
        );

        try {
          if (field === 'leadgen') {
            // Meta Ads lead gen — field arrives on FB Page webhooks when a user
            // submits a lead form. Queue async so we can 200 Meta immediately.
            await this.leadIntakeQueue.add(
              'lead-intake',
              {
                leadgenId: value.leadgen_id as string,
                pageId: value.page_id as string,
                formId: value.form_id as string,
                adId: value.ad_id as string | undefined,
                adsetId: value.adset_id as string | undefined,
                campaignId: value.campaign_id as string | undefined,
                createdTime: value.created_time as number | undefined,
              },
              {
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 },
                // `lead_intake.service` already refuses a duplicate on
                // insert; this spares the Graph API fetch that precedes it.
                ...dedupById(
                  value.leadgen_id
                    ? `lead-${String(value.leadgen_id)}`
                    : undefined,
                ),
              },
            );
          } else if (source === 'instagram' && field === 'comments') {
            await this.ingestInstagramComment(accountId, value, eventTime);
          } else if (source !== 'threads' && field === 'message_reactions') {
            // A reaction delivered as a change (Instagram Login sends its
            // messaging fields this way); same inner shape as messaging[].
            await this.ingestMetaMessagingEvent(
              source,
              accountId,
              value,
              eventTime,
            );
          } else if (source === 'instagram' && field === 'messages') {
            // IG Direct DMs arrive via changes[].field='messages' (NOT
            // entry.messaging[] like FB Messenger). Same inner shape though:
            //   value = { sender:{id}, recipient:{id}, timestamp, message:{mid,text} }
            // Route to the shared ingestMetaMessagingEvent path.
            await this.ingestMetaMessagingEvent(
              'instagram',
              accountId,
              value,
              eventTime,
            );
          } else if (
            source === 'facebook' &&
            (field === 'feed' || field === 'comments')
          ) {
            await this.ingestFacebookFeedEvent(accountId, value, eventTime);
          } else {
            this.logger.verbose(
              `Ignoring ${source} field '${field}' in Phase 1`,
            );
          }
        } catch (err) {
          this.logger.error(
            `${source} webhook handler failed: ${(err as Error).message}`,
          );
        }
      }
    }
  }

  /**
   * Ingest a Meta DM webhook event (FB Messenger or IG Direct).
   *
   * Event shape:
   *   { sender: { id: psid }, recipient: { id: pageId }, timestamp,
   *     message: { mid, text, ...(attachments / reactions / etc) } }
   *
   * Text and file attachments (image / video / audio / file) are kept; an
   * attachment-only message stores empty text. A reaction (`event.reaction`,
   * no `message`) goes to `ingestMetaReaction`. Stickers, shares and read
   * receipts are dropped.
   *
   * Conversation id format:
   *   FB:  `<pageId>:<senderPsid>`   (recipient = page, sender = user)
   *   IG:  `<igUserId>:<senderIgsid>`
   *
   * When the sender is the Page itself (echo of an outbound message), we still
   * upsert with fromMe=true; the unique constraint dedups against our optimistic
   * send insert.
   */
  private async ingestMetaMessagingEvent(
    source: 'facebook' | 'instagram',
    accountId: string,
    event: any,
    eventTime: Date,
  ): Promise<void> {
    const senderId = event?.sender?.id as string | undefined;
    const recipientId = event?.recipient?.id as string | undefined;
    const message = event?.message;

    // A reaction has no `message`: it changes the message it names.
    const reaction: unknown = (event as { reaction?: unknown } | null)
      ?.reaction;
    if (!message && reaction) {
      await this.ingestMetaReaction(source, accountId, event);
      return;
    }

    if (!senderId || !recipientId || !message) {
      this.logger.verbose(
        `${source} messaging event ignored — non-text or missing fields`,
      );
      return;
    }

    const mid = message.mid as string | undefined;
    const text = (message.text as string | undefined) ?? '';
    if (!mid) return;

    // is_echo === true when the Page sent the message (outbound echo).
    const fromMe = message.is_echo === true || senderId === accountId;
    // Other-party id: the user (PSID/IGSID), not the page.
    const otherPartyId = fromMe ? recipientId : senderId;

    // Fan out to EVERY workspace this account is connected to. Platform
    // webhooks fire only once per event, so resolving a single channel would
    // silently drop the DM for every other workspace that shares this account
    // (e.g. an agency and its client both connect the same Page).
    const channels = await this.resolveWebhookChannels(
      source as SupportedPlatform,
      accountId,
    );
    if (channels.length === 0) {
      this.logger.warn(
        `${source} DM webhook: NO CHANNEL FOUND for platform=${source} platformAccountId=${accountId}. ` +
          `Check that the connected channel's platformAccountId matches this id ` +
          `(diff = the IG/page id in webhook vs what OAuth stored).`,
      );
      return;
    }

    // Build the conversation id from the account id our OWN records use
    // (channel.platformAccountId), NOT the raw webhook account id. For
    // Instagram those differ (app-scoped id vs webhook `user_id`), and polling
    // keys conversations off platformAccountId — so keying the webhook off the
    // raw id would split the same thread into two conversations. All resolved
    // channels for one account share the same platformAccountId, so [0] is safe.
    const conversationAccountId = channels[0].platformAccountId;
    const conversationId = `${conversationAccountId}:${otherPartyId}`;

    // Timestamp parsing — FB Messenger sends ms, IG samples sometimes show
    // seconds. Auto-detect: anything below 10^12 is seconds.
    let createdAt: Date = eventTime;
    if (event.timestamp) {
      const tsNum = Number(event.timestamp);
      if (Number.isFinite(tsNum) && tsNum > 0) {
        createdAt = new Date(tsNum < 1e12 ? tsNum * 1000 : tsNum);
      }
    }

    // Enrich author info for inbound messages (not echoes). The webhook payload
    // only contains the platform id of the sender — name + avatar come from the
    // User Profile API. The profile is identical for every workspace, so we
    // resolve it once (using any connected channel's token) instead of per
    // workspace. Best-effort: on failure we ingest null author fields and
    // surface "Unknown" in the UI.
    let authorHandle: string | null = null;
    let authorDisplayName: string | null = null;
    let authorAvatarUrl: string | null = null;
    let metaAvatarUrl: string | null = null;

    if (!fromMe) {
      try {
        const token = await this.channelService.getAccessToken(
          channels[0].id,
          channels[0].workspaceId,
        );
        if (source === 'facebook') {
          const profile = await this.facebookService.getMessengerUserProfile(
            otherPartyId,
            token,
          );
          if (profile) {
            authorHandle = profile.firstName ?? profile.name;
            authorDisplayName = profile.name;
            metaAvatarUrl = profile.profilePictureUrl;
          }
        } else {
          const profile = await this.instagramService.getInstagramUserProfile(
            otherPartyId,
            token,
          );
          if (profile) {
            authorHandle = profile.username;
            authorDisplayName = profile.name ?? profile.username;
            metaAvatarUrl = profile.profilePictureUrl;
          }
        }
      } catch (err) {
        this.logger.warn(
          `${source} DM author enrichment failed for ${otherPartyId}: ${(err as Error).message}`,
        );
      }
      // Meta's profile_pic URL expires within days: store our R2 copy, once
      // for every workspace. A failed copy stores null, which keeps the
      // avatar already on the row.
      authorAvatarUrl = await this.avatars.rehost({
        platform: source,
        platformUserId: otherPartyId,
        sourceUrl: metaAvatarUrl,
      });
    }

    // Stored with Meta's CDN URLs so the webhook answers fast; the rehost job
    // copies them to R2 before those URLs expire.
    const attachments = metaWebhookAttachments(message);

    for (const channel of channels) {
      await this.metaDmMedia.upsertKeepingMedia(
        {
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          platformItemId: mid,
        },
        attachments,
        (kept) =>
          this.inbox.upsertDm({
            workspaceId: channel.workspaceId,
            channelId: channel.id,
            platform: source as SupportedPlatform,
            conversationId,
            platformItemId: mid,
            platformParentId:
              (message.reply_to?.mid as string | undefined) ?? null,
            authorPlatformId: otherPartyId,
            authorHandle,
            authorDisplayName,
            authorAvatarUrl,
            text,
            fromMe,
            platformCreatedAt: createdAt,
            metadata: { raw: event },
            attachments: kept,
          }),
      );
    }

    this.logger.log(
      `${source} DM ingested: convo=${conversationId} mid=${mid} fromMe=${fromMe} channels=${channels.length}`,
    );
  }

  /**
   * A Messenger / Instagram reaction (`message_reactions`): set or cleared
   * on the message it names, under the reacting user's id, or 'me' when the
   * Page / IG account reacted. `unreact` clears that actor only. Fans out to
   * every workspace the account is connected to, as a message does; a
   * workspace that never stored the message changes nothing.
   */
  private async ingestMetaReaction(
    source: 'facebook' | 'instagram',
    accountId: string,
    event: unknown,
  ): Promise<void> {
    const reaction = metaReactionOf(event);
    if (!reaction) {
      this.logger.verbose(`${source} reaction event ignored — unreadable`);
      return;
    }
    const channels = await this.resolveWebhookChannels(
      source as SupportedPlatform,
      accountId,
    );
    for (const channel of channels) {
      const ours =
        reaction.senderId === accountId ||
        reaction.senderId === channel.platformAccountId;
      await this.reactions.applyReaction({
        channelId: channel.id,
        targetPlatformItemId: reaction.mid,
        actorKey: ours ? OUR_REACTION_KEY : reaction.senderId,
        emoji: reaction.emoji,
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Instagram — value shape:
  //   { id, from{id,username}, media{id,...}, text, parent_id? }
  // ──────────────────────────────────────────────────────────────────────
  private async ingestInstagramComment(
    igUserId: string,
    value: any,
    eventTime: Date,
  ): Promise<void> {
    const platformItemId = value.id as string | undefined;
    const mediaId = value.media?.id as string | undefined;
    if (!platformItemId || !mediaId) {
      this.logger.warn('Instagram comment webhook missing id or media.id');
      return;
    }

    await this.ingestFromWebhook({
      platform: 'instagram',
      platformAccountIdToMatch: igUserId,
      platformItemId,
      platformParentId: (value.parent_id as string | undefined) ?? null,
      platformPostId: mediaId,
      authorPlatformId: value.from?.id,
      authorHandle: value.from?.username,
      authorDisplayName: value.from?.username,
      text: (value.text as string | undefined) ?? '',
      eventTime,
    });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Facebook — `feed` field with value.item === 'comment', verb 'add' | 'edit'.
  // Comment shape inside value:
  //   { item: 'comment', verb, comment_id, parent_id, post_id, from, message, created_time }
  // ──────────────────────────────────────────────────────────────────────
  private async ingestFacebookFeedEvent(
    pageId: string,
    value: any,
    eventTime: Date,
  ): Promise<void> {
    if (value.item && value.item !== 'comment') return;
    if (value.verb && value.verb !== 'add' && value.verb !== 'edit') {
      // Don't surface deletions in Phase 1 — would need a soft-delete column.
      return;
    }

    const platformItemId = value.comment_id as string | undefined;
    const postId = value.post_id as string | undefined;
    if (!platformItemId || !postId) {
      this.logger.warn(
        'Facebook comment webhook missing comment_id or post_id',
      );
      return;
    }

    // parent_id can equal post_id for top-level comments — normalize to null.
    let parentId = (value.parent_id as string | undefined) ?? null;
    if (parentId === postId) parentId = null;

    const createdAt = value.created_time
      ? new Date(Number(value.created_time) * 1000)
      : eventTime;

    await this.ingestFromWebhook({
      platform: 'facebook',
      platformAccountIdToMatch: pageId,
      platformItemId,
      platformParentId: parentId,
      platformPostId: postId,
      authorPlatformId: value.from?.id,
      authorHandle: value.from?.id,
      authorDisplayName: value.from?.name,
      text: (value.message as string | undefined) ?? '',
      eventTime: createdAt,
    });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Threads webhooks use their OWN flat payload shape (NOT the FB/IG
  // `{ object, entry[].changes[] }`):
  //   { topic, target_id, time, values: [ { field: 'replies', value: {
  //       id, username, text, timestamp, permalink, profile_picture_url,
  //       replied_to:{ id }, root_post:{ id, owner_id, username } } } ] }
  // ──────────────────────────────────────────────────────────────────────
  private async processThreadsWebhook(payload: any): Promise<void> {
    const values = Array.isArray(payload?.values) ? payload.values : [];
    this.logger.log(
      `threads webhook: topic=${payload?.topic} target=${payload?.target_id} values=${values.length}`,
    );
    for (const v of values) {
      if (v?.field !== 'replies' || !v?.value) continue;
      try {
        await this.ingestThreadsWebhookReply(v.value);
      } catch (err) {
        this.logger.error(
          `Threads reply webhook handler failed: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Ingest a single Threads `replies` webhook value. Author arrives as a flat
   * `username` (Threads has no `from{}` object); the post owner is
   * `root_post.owner_id` (matches our connected channel) and a reply whose
   * username equals `root_post.username` is our own. Only replies on
   * Schedura-published posts are ingested (Phase 1 scope), same as the poller.
   */
  private async ingestThreadsWebhookReply(value: any): Promise<void> {
    const platformItemId = value?.id as string | undefined;
    const rootPost = value?.root_post ?? {};
    const ownerId = rootPost.owner_id as string | undefined;
    const platformPostId = rootPost.id as string | undefined;
    if (!platformItemId || !ownerId || !platformPostId) {
      this.logger.warn(
        'Threads reply webhook missing id / root_post.owner_id / root_post.id',
      );
      return;
    }

    // Fan out to EVERY workspace this Threads account is connected to. The
    // per-channel "our post" check routes the reply to whichever workspace(s)
    // published the post.
    const channels = await this.inbox.findChannelsByPlatformAccount(
      'threads',
      ownerId,
    );
    if (channels.length === 0) {
      this.logger.warn(
        `Threads reply webhook: no connected channel for owner_id ${ownerId}`,
      );
      return;
    }

    // `replied_to.id === root post` marks a top-level comment — normalize to null.
    let parentId = (value?.replied_to?.id as string | undefined) ?? null;
    if (parentId === platformPostId) parentId = null;

    const authorUsername = value?.username as string | undefined;
    const fromMe =
      !!authorUsername && authorUsername === (rootPost.username as string);

    // A reply on our post that literally @mentions our handle is BOTH a comment
    // and a mention. Detect it here so it reaches the Mentions tab instantly on
    // the webhook, instead of waiting for the (≤30s) mentions poll to flag it.
    const ourUsername = (rootPost.username as string | undefined)
      ?.replace(/^@+/, '')
      .trim();
    const isMention =
      !fromMe &&
      !!ourUsername &&
      new RegExp(
        `@${ourUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_.])`,
        'i',
      ).test((value?.text as string | undefined) ?? '');

    const createdAt = value?.timestamp
      ? new Date(value.timestamp as string)
      : new Date();

    for (const channel of channels) {
      // Only ingest replies on posts THIS workspace published (Phase 1 scope).
      const ourPostId = await this.inbox.findOurPostId(
        channel.id,
        platformPostId,
      );
      if (!ourPostId) {
        this.logger.verbose(
          `Threads reply webhook ignored: post ${platformPostId} not from Schedura (channel ${channel.id})`,
        );
        continue;
      }

      await this.inbox.upsertComment({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        platform: 'threads',
        platformItemId,
        platformParentId: parentId,
        platformPostId,
        ourPostId,
        authorHandle: authorUsername ?? null,
        authorDisplayName: authorUsername ?? null,
        authorAvatarUrl:
          (value?.profile_picture_url as string | undefined) ?? null,
        text: (value?.text as string | undefined) ?? '',
        fromMe,
        isMention,
        platformCreatedAt: createdAt,
        metadata: {
          permalink: value?.permalink,
          shortcode: value?.shortcode,
        },
      });
    }

    this.logger.log(
      `Threads reply webhook ingested: reply=${platformItemId} post=${platformPostId} fromMe=${fromMe} isMention=${isMention} channels=${channels.length}`,
    );
  }

  /**
   * Resolve the connected channels a Meta webhook event belongs to.
   *
   * Primary match is on `platformAccountId` (the id our OAuth flow stored),
   * which is correct for Facebook and Threads. Instagram Login is the
   * exception: its webhooks send the professional-account id (`user_id`),
   * while we persist the app-scoped `id` as `platformAccountId` — so an IG
   * event never matches on `platformAccountId`. For IG we therefore fall back
   * to matching `metadata.igWebhookId` (the `user_id` captured at connect).
   *
   * The fallback runs only when the primary lookup finds nothing, so a
   * correctly-keyed channel keeps its existing (fan-out) behaviour untouched.
   */
  private async resolveWebhookChannels(
    platform: SupportedPlatform,
    accountId: string,
  ): Promise<
    Awaited<ReturnType<InboxService['findChannelsByPlatformAccount']>>
  > {
    const primary = await this.inbox.findChannelsByPlatformAccount(
      platform,
      accountId,
    );
    if (primary.length > 0 || platform !== 'instagram') return primary;

    // IG dual-id fallback: the webhook's account id is the `user_id`, stored
    // in metadata rather than platformAccountId.
    return this.inbox.findInstagramChannelsByWebhookId(accountId);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Common ingest path — resolves channel, looks up our post, upserts.
  // Drops the event silently if the comment is on a post we didn't publish
  // (Phase 1 scope: only show comments on Schedura-published posts).
  // ──────────────────────────────────────────────────────────────────────
  private async ingestFromWebhook(args: {
    platform: SupportedPlatform;
    platformAccountIdToMatch: string;
    platformItemId: string;
    platformParentId: string | null;
    platformPostId: string;
    authorPlatformId?: string;
    authorHandle?: string;
    authorDisplayName?: string;
    authorAvatarUrl?: string | null;
    text: string;
    eventTime: Date;
  }): Promise<void> {
    // Fan out to EVERY workspace this account is connected to. The per-channel
    // "our post" check below routes the comment to whichever workspace(s)
    // actually published the post — resolving a single channel would drop the
    // comment entirely whenever the wrong workspace won the lookup.
    const channels = await this.resolveWebhookChannels(
      args.platform,
      args.platformAccountIdToMatch,
    );
    if (channels.length === 0) {
      this.logger.warn(
        `Webhook for ${args.platform} account ${args.platformAccountIdToMatch}: channel not connected`,
      );
      return;
    }

    for (const channel of channels) {
      // Only ingest comments on posts THIS workspace published via Schedura.
      const ourPostId = await this.inbox.findOurPostId(
        channel.id,
        args.platformPostId,
      );
      if (!ourPostId) {
        this.logger.verbose(
          `Webhook ignored: ${args.platform} post ${args.platformPostId} not from Schedura (channel ${channel.id})`,
        );
        continue;
      }

      // Comment webhooks carry only the author's id + name, not their avatar, so
      // realtime comments would render without a profile picture. Fetch it here —
      // after the our-post check above, so we never spend an API call on foreign
      // comments — to match the avatar that polling surfaces via `from{picture}`.
      let authorAvatarUrl: string | null = args.authorAvatarUrl ?? null;
      if (
        !authorAvatarUrl &&
        args.platform === 'facebook' &&
        args.authorPlatformId
      ) {
        try {
          const token = await this.channelService.getAccessToken(
            channel.id,
            channel.workspaceId,
          );
          authorAvatarUrl = await this.facebookService.getCommentAuthorPicture(
            args.platformItemId,
            token,
          );
        } catch (err) {
          this.logger.warn(
            `Facebook comment avatar enrichment failed for ${args.platformItemId}: ${(err as Error).message}`,
          );
        }
      }

      await this.inbox.upsertComment({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        platform: args.platform,
        platformItemId: args.platformItemId,
        platformParentId: args.platformParentId,
        platformPostId: args.platformPostId,
        ourPostId,
        authorPlatformId: args.authorPlatformId,
        authorHandle: args.authorHandle,
        authorDisplayName: args.authorDisplayName,
        authorAvatarUrl,
        text: args.text,
        fromMe: false, // webhooks don't fire for our own comments; safe default
        platformCreatedAt: args.eventTime,
      });
    }
  }

  // ==========================================================================
  // Slack — Events API
  // ==========================================================================

  /**
   * Slack Events API webhook. Receives every event from every workspace where
   * the Schedura app is installed. Routes by `team_id` in the payload.
   *
   * Signature verification: HMAC-SHA256 over `v0:<ts>:<raw_body>` with the
   * Signing Secret. Replay protection: ±5 minutes.
   *
   * url_verification handshake: Slack hits this endpoint once when the URL is
   * registered; we reflect the challenge value back.
   *
   * event_callback: enqueue to BullMQ SLACK_INGEST and respond 200 within 3s
   * so Slack doesn't retry / disable the app.
   */
  @Post('slack/events')
  @HttpCode(HttpStatus.OK)
  async slackEvents(
    @Req() req: ExpressRequest,
    @Headers('x-slack-signature') signature: string | undefined,
    @Headers('x-slack-request-timestamp') timestamp: string | undefined,
  ) {
    // Raw body (configured in main.ts) — Buffer on this route only.
    const rawBuf = req.body as unknown as Buffer;
    const raw = rawBuf?.toString('utf8') ?? '';

    if (
      !verifySlackSignature({
        signingSecret: this.SLACK_SIGNING_SECRET,
        timestamp,
        signature,
        rawBody: raw,
      })
    ) {
      this.logger.warn('Slack webhook signature verification failed');
      throw new HttpException('signature mismatch', HttpStatus.UNAUTHORIZED);
    }

    const payload = JSON.parse(raw) as Record<string, any>;

    // url_verification — Slack expects the challenge back.
    if (payload.type === 'url_verification') {
      return { challenge: payload.challenge };
    }

    // event_callback — the real event. Enqueue and ack fast.
    if (payload.type === 'event_callback') {
      await this.slackQueue.add('ingest', payload, {
        jobId: payload.event_id as string | undefined, // dedupe — Slack retries on non-2xx
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 1000,
        removeOnFail: 500,
      });
      return { ok: true };
    }

    this.logger.warn(`Unhandled Slack payload type: ${payload.type}`);
    return { ok: true };
  }

  // ==========================================================================
  // Telegram — per-bot webhook route
  // ==========================================================================

  @Post('telegram/:routeId')
  @HttpCode(HttpStatus.OK)
  async receiveTelegramUpdate(
    @Param('routeId') routeId: string,
    @Headers('x-telegram-bot-api-secret-token')
    headerSecret: string | undefined,
    @Body() update: Record<string, unknown>,
  ) {
    const channel = await this.inbox.findTelegramChannelByRouteId(routeId);
    if (!channel) {
      this.logger.warn(`Telegram webhook: unknown routeId ${routeId}`);
      return { ok: true };
    }
    if (!verifyTelegramWebhookSecret(routeId, headerSecret)) {
      this.logger.warn(
        `Telegram webhook secret mismatch for routeId ${routeId}`,
      );
      throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
    }
    // The ingest itself is idempotent (it upserts on `chat:message_id`), so this
    // is not correctness - it stops a replayed update doing the work, and the
    // profile fetches inside it, a second time.
    await this.telegramQueue.add(
      'update',
      { channelId: channel.id, workspaceId: channel.workspaceId, update },
      {
        removeOnComplete: true,
        attempts: 3,
        ...telegramUpdateDedup(update),
      },
    );
    return { ok: true };
  }

  // ==========================================================================
  // Maestro bridge — central assistant bot (separate from inbox bots)
  // ==========================================================================

  /**
   * Inbound updates for the CENTRAL Maestro Telegram bot (the owner's private
   * line to their assistant). Distinct from the per-workspace inbox bot route
   * above: one static secret, no routeId, no channel lookup. Verifies the
   * secret then enqueues the raw update for the bridge processor.
   */
  @Post('maestro/telegram')
  @HttpCode(HttpStatus.OK)
  async receiveMaestroTelegram(
    @Headers('x-telegram-bot-api-secret-token')
    headerSecret: string | undefined,
    @Body() update: Record<string, unknown>,
  ) {
    const expected = process.env.MAESTRO_TELEGRAM_WEBHOOK_SECRET || '';
    if (!expected || !headerSecret || !secureCompare(headerSecret, expected)) {
      // Don't leak which check failed; drop quietly (Telegram won't usefully retry).
      return { ok: true };
    }
    // `update_id` is Telegram's own idempotency key - unique per update, and
    // resent unchanged until the webhook answers 2xx.
    await this.maestroBridgeQueue.add(
      'telegram-update',
      { channel: 'telegram', update },
      {
        removeOnComplete: true,
        removeOnFail: 100,
        attempts: 2,
        ...telegramUpdateDedup(update),
      },
    );
    return { ok: true };
  }

  /** GET verification challenge for the central Maestro WhatsApp number. */
  @Get('maestro/whatsapp')
  @HttpCode(HttpStatus.OK)
  verifyMaestroWhatsApp(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    const expected =
      process.env.MAESTRO_WHATSAPP_VERIFY_TOKEN ||
      process.env.META_WEBHOOK_VERIFY_TOKEN ||
      '';
    if (mode === 'subscribe' && !!expected && token === expected) {
      return res.status(HttpStatus.OK).send(challenge);
    }
    return res.status(HttpStatus.FORBIDDEN).send('Verification failed');
  }

  /**
   * Inbound messages for the CENTRAL Maestro WhatsApp number. Separate from the
   * inbox WhatsApp webhook; the processor filters by phone_number_id so foreign
   * numbers are ignored. Meta-signature verified, then enqueued for the bridge.
   */
  @Post('maestro/whatsapp')
  @HttpCode(HttpStatus.OK)
  async receiveMaestroWhatsApp(
    @Req() req: ExpressRequest,
    @Res() res: Response,
  ) {
    const sig = req.headers['x-hub-signature-256'] as string | undefined;
    const raw = (req as unknown as { rawBody?: Buffer }).rawBody;
    const secret =
      process.env.MAESTRO_WHATSAPP_APP_SECRET ||
      process.env.META_APP_SECRET ||
      '';
    const ok =
      !!secret &&
      !!raw &&
      verifyMetaSignature({
        appSecret: secret,
        signatureHeader: sig,
        rawBody: raw,
      });
    if (!ok) {
      this.logger.warn(
        'Maestro WhatsApp webhook signature verification failed',
      );
      return res.status(HttpStatus.UNAUTHORIZED).send('invalid signature');
    }
    res.status(HttpStatus.OK).send('EVENT_RECEIVED');
    try {
      // The dedicated Maestro number's own route - a second door to the same
      // bridge, and the one the first pass at this change missed. The
      // discovery spec below is what found it.
      await this.maestroBridgeQueue.add(
        'whatsapp-update',
        { channel: 'whatsapp', payload: req.body },
        {
          removeOnComplete: true,
          removeOnFail: 100,
          attempts: 2,
          ...whatsappDeliveryDedup(
            parseWhatsAppMessages(req.body).map((m) => m.messageId),
          ),
        },
      );
    } catch (err) {
      this.logger.error(
        `Failed to enqueue Maestro WhatsApp update: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
