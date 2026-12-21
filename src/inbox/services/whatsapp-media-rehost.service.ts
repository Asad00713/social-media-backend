import { Injectable } from '@nestjs/common';
import { ChannelService } from '../../channels/services/channel.service';
import { WhatsAppService } from '../../channels/services/whatsapp.service';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import type { ParsedWhatsAppMedia } from '../../channels/services/whatsapp-webhook.util';

export interface RehostedWhatsAppMedia {
  kind: ParsedWhatsAppMedia['kind'];
  url: string;
  contentType: string;
  /** The file name the sender gave (documents only); null for photos and
   *  voice notes, which have none. */
  name: string | null;
  /** The bytes we stored on R2, not a size Meta reported. */
  size: number;
}

/**
 * Meta's media URLs need the channel's token and expire, so every inbound
 * and echoed file is copied to our own storage. Shared by the live message
 * ingest and the phone-app echo ingest. Throws on any failure: the caller
 * decides what to show instead of the file.
 */
@Injectable()
export class WhatsAppMediaRehostService {
  constructor(
    private readonly channelService: ChannelService,
    private readonly whatsapp: WhatsAppService,
    private readonly r2: CloudflareR2Service,
  ) {}

  async rehost(
    channel: { id: number; workspaceId: string },
    media: ParsedWhatsAppMedia,
  ): Promise<RehostedWhatsAppMedia> {
    const accessToken = await this.channelService.getAccessToken(
      channel.id,
      channel.workspaceId,
    );
    const { buffer, contentType } = await this.whatsapp.downloadMedia(
      accessToken,
      media.mediaId,
    );
    // No 'audio' R2 kind: audio shares the 'voice' prefix and limits.
    const r2Kind = media.kind === 'audio' ? 'voice' : media.kind;
    const finalType = media.mimeType ?? contentType;
    const { publicUrl } = await this.r2.uploadBuffer({
      kind: r2Kind,
      workspaceId: channel.workspaceId,
      buffer,
      contentType: finalType,
      filename: media.filename ?? `whatsapp-${media.mediaId}`,
    });
    return {
      kind: media.kind,
      url: publicUrl,
      contentType: finalType,
      // The R2 key fallback above is ours, not the sender's, so it never
      // becomes the name shown in the inbox.
      name: media.filename ?? null,
      size: buffer.length,
    };
  }
}
