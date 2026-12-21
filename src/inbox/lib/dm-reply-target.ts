import { BadRequestException } from '@nestjs/common';
import {
  PLATFORM_CONFIG,
  type SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import type { InboxItem } from '../../drizzle/schema/inbox.schema';

/**
 * Platforms where a DM can answer one specific message. Slack replies are
 * threads (a different thing) and Bluesky chat has no reply API.
 */
export const DM_REPLY_PLATFORMS: ReadonlySet<SupportedPlatform> =
  new Set<SupportedPlatform>([
    'whatsapp',
    'telegram',
    'discord',
    'facebook',
    'instagram',
    'mastodon',
  ]);

/** `metadata.source` of a DM row opened by Discord's `/ask` slash command. */
const DISCORD_ASK_SOURCE = 'slash:ask';

export const CANNOT_REPLY_TO_MESSAGE = "That message can't be replied to.";

/** 400 with the platform's display name when it has no single-message reply. */
export function assertDmRepliesSupported(platform: SupportedPlatform): void {
  if (DM_REPLY_PLATFORMS.has(platform)) return;
  const label = PLATFORM_CONFIG[platform]?.name ?? platform;
  throw new BadRequestException(
    `Replies to a single message aren't supported on ${label}.`,
  );
}

export type DmReplyTargetCheck =
  | { ok: true; platformItemId: string }
  /**
   * `gone`: the row no longer exists or the message was deleted. `invalid`:
   * it is not a message of this conversation that the platform knows.
   */
  | { ok: false; reason: 'gone' | 'invalid' };

/**
 * Whether `parent` is a message the next send in this conversation may reply
 * to: a DM of the same channel and conversation, not deleted, that has the
 * platform's own message id (a failed or pending send has none; a Discord
 * `/ask` question has an interaction id instead).
 */
export function checkDmReplyTarget(
  parent:
    | Pick<
        InboxItem,
        'channelId' | 'conversationId' | 'type' | 'platformItemId' | 'metadata'
      >
    | null
    | undefined,
  where: { channelId: number; conversationId: string },
): DmReplyTargetCheck {
  if (!parent) return { ok: false, reason: 'gone' };
  const metadata = parent.metadata as Record<string, unknown> | null;
  if (metadata?.deletedAt != null) return { ok: false, reason: 'gone' };
  if (
    // A Discord `/ask` question is stored under its interaction id, which no
    // message reference can point at (discord-ingest.processor).
    metadata?.source === DISCORD_ASK_SOURCE ||
    parent.type !== 'dm' ||
    parent.channelId !== where.channelId ||
    parent.conversationId !== where.conversationId ||
    !parent.platformItemId?.trim()
  ) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, platformItemId: parent.platformItemId };
}
