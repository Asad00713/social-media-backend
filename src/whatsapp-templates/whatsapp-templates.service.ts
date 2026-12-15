import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../drizzle/db';
import {
  whatsappMessageTemplates,
  type WhatsAppMessageTemplate,
  type WhatsAppTemplateCategory,
  type WhatsAppTemplateStatus,
} from '../drizzle/schema/whatsapp-templates.schema';
import { WhatsAppService } from '../channels/services/whatsapp.service';
import { ChannelService } from '../channels/services/channel.service';
import type { ParsedTemplateEvent } from '../channels/services/whatsapp-template.util';
import { resolveRejectionReason } from './lib/template-transitions';

// Lives with the status planner now (lib/template-transitions); re-exported so
// the webhook path and older importers keep one source.
export { resolveRejectionReason };

@Injectable()
export class WhatsAppTemplatesService {
  private readonly logger = new Logger(WhatsAppTemplatesService.name);

  constructor(
    private readonly whatsapp: WhatsAppService,
    private readonly channels: ChannelService,
  ) {}

  async listForWorkspace(
    workspaceId: string,
  ): Promise<WhatsAppMessageTemplate[]> {
    return db
      .select()
      .from(whatsappMessageTemplates)
      .where(eq(whatsappMessageTemplates.workspaceId, workspaceId))
      .orderBy(asc(whatsappMessageTemplates.name));
  }

  /**
   * Apply a webhook status event to EVERY row matching (wabaId,
   * metaTemplateId) — plural on purpose. One WABA can be connected to more
   * than one workspace, and updating only the first row is precisely the
   * fan-out bug this team has shipped before.
   */
  async applyStatusEvents(events: ParsedTemplateEvent[]): Promise<void> {
    for (const event of events) {
      const reason = resolveRejectionReason(event.reason);

      const updateValues: Partial<
        typeof whatsappMessageTemplates.$inferInsert
      > = {
        status: event.status as WhatsAppTemplateStatus,
        updatedAt: new Date(),
      };
      if (reason !== undefined) {
        updateValues.rejectionReason = reason;
      }
      if (event.category !== undefined) {
        updateValues.category = event.category as WhatsAppTemplateCategory;
      }

      const updated = await db
        .update(whatsappMessageTemplates)
        .set(updateValues)
        .where(
          and(
            eq(whatsappMessageTemplates.wabaId, event.wabaId),
            eq(whatsappMessageTemplates.metaTemplateId, event.metaTemplateId),
          ),
        )
        .returning({ id: whatsappMessageTemplates.id });

      if (updated.length === 0) {
        this.logger.debug(
          `No local template row for waba=${event.wabaId} metaTemplateId=${event.metaTemplateId}; ignoring event`,
        );
      }
    }
  }

  /**
   * Meta first: delete at Meta, and only remove the local row if that
   * succeeds. If Meta rejects, the local row must survive so the list does
   * not lie about what still exists.
   */
  async deleteTemplate(workspaceId: string, id: string): Promise<void> {
    const [row] = await db
      .select()
      .from(whatsappMessageTemplates)
      .where(
        and(
          eq(whatsappMessageTemplates.id, id),
          eq(whatsappMessageTemplates.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    if (!row) {
      throw new NotFoundException('Template not found');
    }

    // A draft was never sent to Meta (no Meta id): there is nothing to delete
    // there, only the local row.
    if (row.metaTemplateId) {
      const accessToken = await this.channels.getAccessToken(
        row.channelId,
        workspaceId,
      );
      await this.whatsapp.deleteMessageTemplate(
        accessToken,
        row.wabaId,
        row.name,
        row.metaTemplateId,
      );
    }

    await db
      .delete(whatsappMessageTemplates)
      .where(eq(whatsappMessageTemplates.id, id));
  }
}
