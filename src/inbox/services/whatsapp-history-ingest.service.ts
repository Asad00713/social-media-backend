import { Injectable, Logger } from '@nestjs/common';
import {
  InboxService,
  type ImportedDmRow,
  type MediaPlaceholderKind,
} from '../inbox.service';
import { WhatsAppContactsRepository } from '../repositories/whatsapp-contacts.repository';
import { CoexistenceStateRepository } from '../../channels/coexistence/coexistence-state.repository';
import {
  WhatsAppMediaRehostService,
  type RehostedWhatsAppMedia,
} from './whatsapp-media-rehost.service';
import {
  parseHistory,
  splitWhatsAppChanges,
  type ParsedHistoryMessage,
} from '../../channels/services/whatsapp-coexistence-webhook.util';

interface HistoryChannel {
  id: number;
  workspaceId: string;
  platformAccountId: string;
  accountName: string;
}

/** Where a message came from: a chunk (has a phase) or the media follow-up. */
interface HistorySource {
  phase: number | null;
}

/** The placeholder kind of a media message: the inbox has no `voice`, it is `audio`. */
function placeholderKindOf(
  kind: NonNullable<ParsedHistoryMessage['media']>['kind'],
): MediaPlaceholderKind {
  return kind === 'voice' ? 'audio' : kind;
}

/**
 * `history`: the last six months of chats of the Business app, sent as chunks
 * in the hours after the number is connected, plus a later follow-up that
 * carries the media ids of the last 14 days.
 *
 * Every row goes through `importDms` / `attachImportedMedia`, never `upsertDm`:
 * history is old, so it must not notify anyone, raise unread, open a reply
 * window or bring a Later conversation back to All. A history row never
 * overwrites a live row with the same id (`importDms` is DO NOTHING).
 *
 * Every write is idempotent, so a retried job is safe. Progress is recorded
 * only after the rows are stored, so a failed write is retried before the
 * import claims to be further along than it is.
 */
@Injectable()
export class WhatsAppHistoryIngestService {
  private readonly logger = new Logger(WhatsAppHistoryIngestService.name);

  constructor(
    private readonly inbox: InboxService,
    private readonly rehost: WhatsAppMediaRehostService,
    private readonly contacts: WhatsAppContactsRepository,
    private readonly state: CoexistenceStateRepository,
  ) {}

  async ingest(payload: unknown): Promise<void> {
    for (const change of splitWhatsAppChanges(payload)) {
      if (change.field !== 'history') continue;

      const pnid = change.phoneNumberId;
      const channel = pnid
        ? await this.inbox.findChannelByPlatformAccount('whatsapp', pnid)
        : undefined;
      if (!pnid || !channel) {
        this.logger.warn(
          `No whatsapp channel for phone_number_id=${pnid ?? '(none)'}; dropping history`,
        );
        continue;
      }

      for (const item of parseHistory(change)) {
        switch (item.kind) {
          case 'declined':
            await this.state.markHistoryDeclined(channel.id);
            break;
          case 'error':
            await this.state.recordHistoryError(channel.id, {
              code: item.code,
              message: item.message ?? 'History import failed',
            });
            break;
          case 'chunk': {
            const source: HistorySource = { phase: item.phase };
            const names = await this.namesOf(channel, item.messages);
            const rows = item.messages.map((m) =>
              this.rowOf(channel, pnid, m, source, names),
            );
            if (rows.length > 0) {
              await this.inbox.importDms(channel.workspaceId, channel.id, rows);
            }
            // After the rows are stored, never before.
            await this.state.recordHistoryProgress(channel.id, {
              phase: item.phase,
              progress: item.progress,
            });
            for (const m of item.messages) {
              if (m.kind === 'media') {
                await this.attachMedia(channel, pnid, m, source, names);
              }
            }
            break;
          }
          case 'media': {
            const source: HistorySource = { phase: null };
            const names = await this.namesOf(channel, item.messages);
            for (const m of item.messages) {
              await this.attachMedia(channel, pnid, m, source, names);
            }
            break;
          }
        }
      }
    }
  }

  /** The saved Business-app names of the customers in these messages. */
  private async namesOf(
    channel: HistoryChannel,
    messages: ParsedHistoryMessage[],
  ): Promise<Map<string, string>> {
    const keys = new Set<string>();
    for (const m of messages) if (!m.fromMe) keys.add(m.contactKey);
    return keys.size === 0
      ? new Map()
      : this.contacts.namesFor(channel.id, [...keys]);
  }

  private rowOf(
    channel: HistoryChannel,
    pnid: string,
    m: ParsedHistoryMessage,
    source: HistorySource,
    names: Map<string, string>,
    attachment?: RehostedWhatsAppMedia,
  ): ImportedDmRow {
    const metadata: Record<string, unknown> = {
      history: { phase: source.phase, status: m.status },
    };
    if (m.location) metadata.location = m.location;
    if (m.contact) metadata.contact = m.contact;
    if (m.kind === 'placeholder') {
      metadata.mediaPlaceholder = { kind: null };
    } else if (m.kind === 'media' && m.media && !attachment) {
      metadata.mediaPlaceholder = { kind: placeholderKindOf(m.media.kind) };
    }

    const author = m.fromMe
      ? {
          // The channel is the author, as for a message sent from Schedura.
          authorPlatformId: channel.platformAccountId,
          authorHandle: channel.accountName,
          authorDisplayName: channel.accountName,
        }
      : (() => {
          const handle = m.waId ? `+${m.waId}` : m.contactKey;
          return {
            authorPlatformId: m.contactKey,
            authorHandle: handle,
            authorDisplayName: names.get(m.contactKey) ?? handle,
          };
        })();

    return {
      conversationId: `${pnid}:${m.contactKey}`,
      platformItemId: m.messageId,
      ...(m.parentMessageId ? { platformParentId: m.parentMessageId } : {}),
      fromMe: m.fromMe,
      ...author,
      text: m.kind === 'placeholder' ? '' : m.text,
      platformCreatedAt: m.timestamp,
      metadata,
      ...(attachment
        ? {
            attachments: [
              {
                kind: attachment.kind,
                url: attachment.url,
                contentType: attachment.contentType,
                name: attachment.name,
                size: attachment.size,
              },
            ],
          }
        : {}),
    };
  }

  /**
   * Fill in the media of a history message: copy the file to our storage, then
   * attach it to the row the chunk imported. When there is no such row (the
   * follow-up came first, or the chunk is not in yet) the row is imported
   * with the file; `importDms` leaves a live row with the same id alone.
   */
  private async attachMedia(
    channel: HistoryChannel,
    pnid: string,
    m: ParsedHistoryMessage,
    source: HistorySource,
    names: Map<string, string>,
  ): Promise<void> {
    if (!m.media) return;
    const kind = placeholderKindOf(m.media.kind);
    const target = {
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      platformItemId: m.messageId,
    };

    let file: RehostedWhatsAppMedia;
    try {
      file = await this.rehost.rehost(channel, m.media);
    } catch (err) {
      this.logger.warn(
        `WhatsApp history media rehost failed for ${m.messageId}: ${(err as Error).message}`,
      );
      const marked = await this.inbox.attachImportedMedia({
        ...target,
        attachment: null,
        kind,
      });
      if (!marked) {
        await this.inbox.importDms(channel.workspaceId, channel.id, [
          this.rowOf(channel, pnid, m, source, names),
        ]);
      }
      return;
    }

    const attachment = {
      kind: file.kind,
      url: file.url,
      contentType: file.contentType,
      name: file.name,
      size: file.size,
    };
    const attached = await this.inbox.attachImportedMedia({
      ...target,
      attachment,
      kind,
      ...(m.text ? { caption: m.text } : {}),
    });
    if (!attached) {
      await this.inbox.importDms(channel.workspaceId, channel.id, [
        this.rowOf(channel, pnid, m, source, names, file),
      ]);
    }
  }
}
