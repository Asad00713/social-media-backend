import { Injectable, Logger } from '@nestjs/common';
import { InboxService } from '../inbox.service';
import {
  parseEditsAndRevokes,
  type WhatsAppChange,
} from '../../channels/services/whatsapp-coexistence-webhook.util';

/**
 * Edits and deletions of messages already in the inbox. They arrive on
 * `messages` (the customer changed theirs) and on `smb_message_echoes` (the
 * business changed theirs in the phone app). They only ever change an
 * existing row: a row we never stored stays unstored, so an edit or revoke
 * can never create one.
 */
@Injectable()
export class WhatsAppMessageEditsService {
  private readonly logger = new Logger(WhatsAppMessageEditsService.name);

  constructor(private readonly inbox: InboxService) {}

  async apply(change: WhatsAppChange): Promise<void> {
    const { edits, revokes } = parseEditsAndRevokes(change);
    if (edits.length === 0 && revokes.length === 0) return;

    const pnid = change.phoneNumberId;
    const channel = pnid
      ? await this.inbox.findChannelByPlatformAccount('whatsapp', pnid)
      : undefined;
    if (!channel) {
      this.logger.warn(
        `No whatsapp channel for phone_number_id=${pnid ?? '(none)'}; dropping ${edits.length} edit(s) and ${revokes.length} revoke(s)`,
      );
      return;
    }

    for (const edit of edits) {
      // An edit with no text (say, a media edit with no caption) changes nothing we show.
      if (edit.text === null) continue;
      await this.inbox.editDmByPlatformItemId({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        platformItemId: edit.originalMessageId,
        text: edit.text,
        editedAt: edit.at,
      });
    }
    for (const revoke of revokes) {
      await this.inbox.softDeleteDmByPlatformItemId({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        platformItemId: revoke.originalMessageId,
      });
    }
  }
}
