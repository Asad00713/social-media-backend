import { Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../drizzle/db';
import {
  whatsappMessageTemplates,
  type WhatsAppMessageTemplate,
} from '../drizzle/schema/whatsapp-templates.schema';
import { WhatsAppService } from '../channels/services/whatsapp.service';
import { ChannelService } from '../channels/services/channel.service';
import { resolveRejectionReason } from './lib/template-transitions';

// Lives with the status planner now (lib/template-transitions); re-exported so
// older importers keep one source.
export { resolveRejectionReason };

@Injectable()
export class WhatsAppTemplatesService {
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
