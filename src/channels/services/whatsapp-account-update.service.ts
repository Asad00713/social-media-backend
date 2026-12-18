import { Injectable, Logger } from '@nestjs/common';
import { ChannelService } from './channel.service';
import { ChannelHealthNotifier } from './channel-health-notifier.service';
import { CoexistenceStateRepository } from '../coexistence/coexistence-state.repository';
import {
  parseAccountUpdate,
  splitWhatsAppChanges,
} from './whatsapp-coexistence-webhook.util';

/** Events that mean the number is no longer connected to us. */
const DISCONNECT_EVENTS = new Set(['PARTNER_REMOVED', 'ACCOUNT_OFFBOARDED']);

/**
 * What the Channels page shows under "Reconnect needed". Plain words, no
 * Meta jargon; the reason is Meta's `disconnection_info.reason`.
 */
export function disconnectCopy(event: string, reason: string | null): string {
  if (reason === 'PRIMARY_INACTIVITY') {
    return 'The WhatsApp Business app on your phone was inactive for 14 days, so it was disconnected.';
  }
  if (reason === 'COMPANION_INACTIVITY') {
    return 'A linked device was inactive for 30 days, so WhatsApp disconnected it.';
  }
  if (reason === 'BUSINESS_DOWNGRADE') {
    return 'This number moved to personal WhatsApp, so it was disconnected.';
  }
  if (reason === 'CHANGE_NUMBER') {
    return 'This number was changed in the WhatsApp Business app, so it was disconnected.';
  }
  if (reason === 'USER_RE_REGISTERED' || event === 'ACCOUNT_OFFBOARDED') {
    return 'This number was set up on a new phone, so it was disconnected.';
  }
  if (reason === 'ACCOUNT_DISCONNECTED') {
    return 'WhatsApp disconnected this number from the Business Platform.';
  }
  return 'This number was disconnected in the WhatsApp Business app.';
}

/**
 * `account_update`: the connection lifecycle of a WhatsApp number. When the
 * business disconnects it in the Business app (or Meta does, after 14 days of
 * phone inactivity), the channel is marked `expired` so it shows "Reconnect
 * needed" with the reason, and the owner gets the reconnect email. It is not
 * the soft `disconnected` status: that means a person removed it in Schedura.
 *
 * Reconnecting is a new Embedded Signup, so PARTNER_ADDED / ACCOUNT_RECONNECTED
 * and the rest are only logged.
 */
@Injectable()
export class WhatsAppAccountUpdateService {
  private readonly logger = new Logger(WhatsAppAccountUpdateService.name);

  constructor(
    private readonly channels: ChannelService,
    private readonly health: ChannelHealthNotifier,
    private readonly coexistence: CoexistenceStateRepository,
  ) {}

  async apply(payload: unknown): Promise<void> {
    for (const change of splitWhatsAppChanges(payload)) {
      const update = parseAccountUpdate(change);
      if (!update) continue;

      if (!DISCONNECT_EVENTS.has(update.event)) {
        this.logger.log(
          `WhatsApp account_update ${update.event} for waba=${update.wabaId ?? '(none)'}; nothing to change`,
        );
        continue;
      }
      if (!update.wabaId) {
        this.logger.warn(
          `WhatsApp account_update ${update.event} without a WABA id; skipped`,
        );
        continue;
      }

      const channels = await this.channels.findLiveWhatsAppChannelsByWabaId(
        update.wabaId,
      );
      if (channels.length === 0) {
        this.logger.warn(
          `No live whatsapp channel for waba=${update.wabaId}; ${update.event} ignored`,
        );
        continue;
      }

      const now = new Date();
      const lastError = disconnectCopy(update.event, update.reason);
      for (const channel of channels) {
        await this.health.markExpired(channel.id, {
          lastError,
          lastErrorAt: now,
          updatedAt: now,
        });
        await this.coexistence.recordDisconnection(channel.id, {
          event: update.event,
          reason: update.reason,
          initiatedBy: update.initiatedBy,
          at: update.at.toISOString(),
        });
      }
    }
  }
}
