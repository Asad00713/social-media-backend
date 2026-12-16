import { Inject, Injectable, Logger } from '@nestjs/common';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { ParsedWhatsAppStatus } from '../../channels/services/whatsapp-webhook.util';
import { formatTemplateDate } from '../../whatsapp-templates/lib/template-dates';
import { sendErrorOf } from '../../whatsapp-templates/lib/send-errors';
import type { TemplateCategory } from '../../whatsapp-templates/types/template-spec.types';
import type { DeliveryInfo } from '../conversations/dto/contract';
import { InboxRealtimeService } from '../conversations/services/inbox-realtime.service';
import { InboxService } from '../inbox.service';
import {
  applyDelivery,
  contactFirstName,
  conversationIdOf,
  readFailureContext,
  templatePausedUntil,
  workspaceZone,
} from '../repositories/delivery-status.repository';

const CATEGORIES = new Set<string>(['MARKETING', 'UTILITY', 'AUTHENTICATION']);
const UNNAMED_TEMPLATE = 'This message';
const UNNAMED_CONTACT = 'This contact';

const errName = (err: unknown): string =>
  err instanceof Error ? err.name : typeof err;

/**
 * Delivery receipts for the WhatsApp messages we sent (BE-3): `sent`,
 * `delivered`, `read` and `failed` land on `inbox_items.metadata.delivery`,
 * and the open conversation redraws its ticks. A receipt that would move the
 * state backwards, or for a message we do not hold, changes nothing and is not
 * an error (`applyDelivery` decides, in one UPDATE).
 */
@Injectable()
export class WhatsAppDeliveryStatusService {
  private readonly logger = new Logger(WhatsAppDeliveryStatusService.name);

  constructor(
    private readonly inbox: InboxService,
    private readonly realtime: InboxRealtimeService,
    @Inject(DRIZZLE) private readonly db: DbType,
  ) {}

  /** Never throws: each status is isolated, a failure is logged and the next one runs. */
  async apply(statuses: ParsedWhatsAppStatus[]): Promise<void> {
    for (const s of statuses) {
      try {
        await this.applyOne(s);
      } catch (err) {
        this.logger.error(
          `WhatsApp delivery status ${s.status} for ${s.messageId} failed: ${errName(err)}`,
        );
      }
    }
  }

  private async applyOne(s: ParsedWhatsAppStatus): Promise<void> {
    // One number = one channel (Embedded Signup refuses a number another
    // workspace owns), the same single resolution the message ingest uses.
    // `findChannelByPlatformAccount` is `@deprecated` because it picks one
    // channel of many; that is safe here: `whatsapp-onboarding.service.ts`
    // rejects a number another workspace already owns, so there is only one.
    const channel = await this.inbox.findChannelByPlatformAccount(
      'whatsapp',
      s.phoneNumberId,
    );
    if (!channel) return;

    const delivery: DeliveryInfo = {
      state: s.status,
      at: s.timestamp.toISOString(),
      error: s.status === 'failed' ? await this.errorOf(channel.id, s) : null,
    };
    const changed = await applyDelivery(this.db, {
      channelId: channel.id,
      messageId: s.messageId,
      delivery,
    });
    if (!changed) return;

    const conversationId = await conversationIdOf(this.db, {
      workspaceId: changed.workspaceId,
      threadKey: changed.threadKey,
    });
    if (!conversationId) return;
    // Both: the list row (`conversation.upserted`) is refreshed by the first;
    // an open thread only refetches its timeline on an entry-less append.
    this.realtime.conversationChanged(changed.workspaceId, conversationId);
    this.realtime.timelineAppended(
      changed.workspaceId,
      conversationId,
      null,
      null,
    );
  }

  /** The words for a `failed` receipt (spec 5.10), from what the message was. */
  private async errorOf(
    channelId: number,
    s: ParsedWhatsAppStatus,
  ): Promise<NonNullable<DeliveryInfo['error']>> {
    const ctx = await readFailureContext(this.db, {
      channelId,
      messageId: s.messageId,
    });
    const template = ctx?.template ?? null;
    const category: TemplateCategory =
      template && CATEGORIES.has(template.category)
        ? (template.category as TemplateCategory)
        : 'UTILITY';

    let firstName = UNNAMED_CONTACT;
    if (ctx?.conversationId) {
      firstName =
        (await contactFirstName(this.db, {
          workspaceId: ctx.workspaceId,
          channelId,
          conversationId: ctx.conversationId,
        })) ?? UNNAMED_CONTACT;
    }

    let pausedUntil: string | null = null;
    if (ctx && template?.templateId) {
      const until = await templatePausedUntil(this.db, {
        workspaceId: ctx.workspaceId,
        templateId: template.templateId,
      });
      if (until) {
        pausedUntil = formatTemplateDate(
          until,
          await workspaceZone(this.db, ctx.workspaceId),
          'time',
          new Date(),
        );
      }
    }

    const first = s.errors[0];
    const mapped = sendErrorOf(
      first
        ? {
            code: first.code,
            title: first.title,
            message: first.message ?? first.details,
          }
        : { code: null },
      {
        firstName,
        templateName: template?.name ?? UNNAMED_TEMPLATE,
        category,
        recipient: s.recipientId,
        pausedUntil,
      },
    );
    return {
      code: mapped.code,
      metaCode: mapped.metaCode,
      title: mapped.title,
      detail: mapped.detail,
    };
  }
}
