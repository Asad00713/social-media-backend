import { Injectable, Logger } from '@nestjs/common';
import { InboxService } from '../inbox.service';
import { WhatsAppContactsRepository } from '../repositories/whatsapp-contacts.repository';
import {
  parseStateSync,
  splitWhatsAppChanges,
} from '../../channels/services/whatsapp-coexistence-webhook.util';

/**
 * `smb_app_state_sync`: the contacts of the Business app, sent once when the
 * number is connected and again for each add, edit or remove.
 *
 * Every change is saved in the address book (so names reach messages that
 * arrive later). A contact that was added or renamed also renames the
 * conversations that already exist. A remove renames nothing: the name
 * already on a message stays on it.
 */
@Injectable()
export class WhatsAppContactsIngestService {
  private readonly logger = new Logger(WhatsAppContactsIngestService.name);

  constructor(
    private readonly inbox: InboxService,
    private readonly contacts: WhatsAppContactsRepository,
  ) {}

  async ingest(payload: unknown): Promise<void> {
    for (const change of splitWhatsAppChanges(payload)) {
      if (change.field !== 'smb_app_state_sync') continue;

      const pnid = change.phoneNumberId;
      const channel = pnid
        ? await this.inbox.findChannelByPlatformAccount('whatsapp', pnid)
        : undefined;
      if (!pnid || !channel) {
        this.logger.warn(
          `No whatsapp channel for phone_number_id=${pnid ?? '(none)'}; dropping contacts sync`,
        );
        continue;
      }

      const parsed = parseStateSync(change);
      if (parsed.length === 0) continue;

      const applied = await this.contacts.upsertMany(channel.id, parsed);
      for (const c of applied) {
        if (c.action !== 'add' || !c.fullName) continue;
        const conversationIds = [c.waId, c.userId]
          .filter((k): k is string => !!k)
          .map((k) => `${pnid}:${k}`);
        await this.inbox.renameDmParticipant({
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          conversationIds,
          name: c.fullName,
        });
      }
    }
  }
}
