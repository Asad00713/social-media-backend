import { ArrayMaxSize, IsArray, IsString } from 'class-validator';

/** Discord allows 500 channels per server, so no honest list is longer. */
export const DISCORD_INBOX_CHANNELS_MAX = 500;

/**
 * The text channels of a connected Discord server whose every message reaches
 * the inbox. An empty list means only DMs and mentions arrive (the default).
 * The ids are checked against the server's own channels by the service.
 */
export class UpdateDiscordInboxChannelsDto {
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(DISCORD_INBOX_CHANNELS_MAX)
  channelIds!: string[];
}
