import { Injectable } from '@nestjs/common';
import type { ChannelResponseDto } from '../channels/dto/channel.dto';
import { ChannelService } from '../channels/services/channel.service';
import { templateError } from './whatsapp-template-errors';

/** The active WhatsApp numbers of one WABA, lowest channel id first. */
export interface WabaChannels {
  wabaId: string;
  channels: ChannelResponseDto[];
}

/** The channel whose token acts for a WABA (spec 5.1). */
export interface ActingChannel {
  channelId: number;
  accessToken: string;
  /** Every active number of the WABA, acting channel's first. */
  phoneNumberIds: string[];
}

export function wabaIdOf(channel: ChannelResponseDto): string | null {
  const raw: unknown = channel.metadata?.wabaId;
  return typeof raw === 'string' && raw ? raw : null;
}

export function phoneNumberIdOf(channel: ChannelResponseDto): string {
  return String(channel.metadata?.phoneNumberId ?? channel.platformAccountId);
}

/**
 * Which token and channel act for a WABA. A WABA in a workspace may hold
 * several numbers; the acting channel is the lowest-id active one (spec 5.1),
 * so the choice is stable between calls. Channels with no string
 * `metadata.wabaId` belong to no WABA and are skipped.
 */
@Injectable()
export class WabaResolver {
  constructor(private readonly channels: ChannelService) {}

  /** Active WhatsApp channels grouped by WABA; groups ordered by their lowest channel id. */
  async listWabas(workspaceId: string): Promise<WabaChannels[]> {
    const active = await this.channels.getWorkspaceChannels(workspaceId, {
      platform: 'whatsapp',
      isActive: true,
    });
    return this.group(active);
  }

  /** The token and numbers to act with for `wabaId`, or the reason there are none. */
  async resolveActing(
    workspaceId: string,
    wabaId: string,
  ): Promise<ActingChannel> {
    const group = (await this.listWabas(workspaceId)).find(
      (g) => g.wabaId === wabaId,
    );

    if (!group) {
      // A number that exists but is disconnected or plan-locked is a different
      // problem from a WABA this workspace never had: reconnect vs. wrong id.
      const everything = await this.channels.getWorkspaceChannels(workspaceId, {
        platform: 'whatsapp',
        includeDisconnected: true,
      });
      const known = everything.some((c) => wabaIdOf(c) === wabaId);
      throw known
        ? templateError('NO_ACTIVE_CHANNEL', { details: { wabaId } })
        : templateError('WABA_NOT_FOUND');
    }

    const acting = group.channels[0];
    const accessToken = await this.channels.getAccessToken(
      acting.id,
      workspaceId,
    );
    return {
      channelId: acting.id,
      accessToken,
      phoneNumberIds: group.channels.map(phoneNumberIdOf),
    };
  }

  private group(channels: ChannelResponseDto[]): WabaChannels[] {
    const byWaba = new Map<string, ChannelResponseDto[]>();
    for (const channel of channels) {
      const wabaId = wabaIdOf(channel);
      if (!wabaId) continue;
      const list = byWaba.get(wabaId);
      if (list) list.push(channel);
      else byWaba.set(wabaId, [channel]);
    }
    return [...byWaba.entries()]
      .map(([wabaId, list]) => ({
        wabaId,
        channels: [...list].sort((a, b) => a.id - b.id),
      }))
      .sort((a, b) => a.channels[0].id - b.channels[0].id);
  }
}
