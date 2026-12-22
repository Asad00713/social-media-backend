import { BadRequestException } from '@nestjs/common';

/**
 * The platform id a Telegram message is stored under: `${chatId}:${messageId}`.
 *
 * Telegram numbers messages per chat (1, 2, 3… in every chat with a bot),
 * and `inbox_items` is unique on (channel_id, platform_item_id), so a bare
 * `message_id` let chat B's message 5 land on chat A's row. Chat ids can be
 * negative (groups: -1001234), so the id is split on its LAST ':'.
 *
 * A bare id (no ':') is a row stored before ids were qualified: it is read
 * as the message id, in the conversation's own chat.
 */
export function telegramItemId(
  chatId: number | string,
  messageId: number | string,
): string {
  return `${chatId}:${messageId}`;
}

export interface ParsedTelegramItemId {
  /** null for a bare legacy id: the chat is the conversation's. */
  chatId: string | null;
  messageId: number;
}

const MESSAGE_ID = /^\d+$/;
const CHAT_ID = /^-?\d+$/;

/** A stored Telegram platform id, qualified or bare; null when it is neither. */
export function parseTelegramItemId(
  platformItemId: string,
): ParsedTelegramItemId | null {
  const cut = platformItemId.lastIndexOf(':');
  const chatId = cut === -1 ? null : platformItemId.slice(0, cut);
  const raw = cut === -1 ? platformItemId : platformItemId.slice(cut + 1);
  if (chatId !== null && !CHAT_ID.test(chatId)) return null;
  if (!MESSAGE_ID.test(raw)) return null;
  const messageId = Number(raw);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return null;
  return { chatId, messageId };
}

/**
 * The message id the Bot API takes for a stored platform id in chat
 * `chatId`. A 400 before any call when the id is unreadable, or names a
 * message of another chat.
 */
export function telegramMessageId(
  platformItemId: string,
  chatId: number | string,
): number {
  const parsed = parseTelegramItemId(platformItemId);
  if (!parsed) {
    throw new BadRequestException(
      `Not a Telegram message id: "${platformItemId}"`,
    );
  }
  if (parsed.chatId !== null && parsed.chatId !== String(chatId)) {
    throw new BadRequestException(
      `Telegram message "${platformItemId}" is not in chat ${chatId}`,
    );
  }
  return parsed.messageId;
}
