import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import type { SendFailureCode } from '../dto/contract';

/** Body of every failed send/action: `{ code, message, retryable }`. */
export interface SendErrorBody {
  code: SendFailureCode;
  message: string;
  retryable: boolean;
  /** WhatsApp template sends only: the failure's second line (spec 5.10). */
  detail?: string;
  /** WhatsApp template sends only: Meta's own error code (0 = none). */
  metaCode?: number;
}

export class InboxSendError extends HttpException {
  constructor(status: HttpStatus, body: SendErrorBody) {
    super(body, status);
  }
}

/**
 * The reply-window check refused the send (D19). Thrown by the check itself,
 * so a ForbiddenException from anywhere else (workspace access) is never
 * mistaken for a closed window.
 */
export class ReplyWindowClosedError extends InboxSendError {
  constructor(message = 'Cannot reply to this conversation right now') {
    super(HttpStatus.FORBIDDEN, {
      code: 'REPLY_WINDOW_CLOSED',
      message,
      retryable: false,
    });
  }
}

/** The channel row is not `connected`: the platform call is never attempted. */
export class ChannelNotConnectedError extends Error {
  constructor(
    message = 'This channel is disconnected. Reconnect it to continue.',
  ) {
    super(message);
    this.name = 'ChannelNotConnectedError';
  }
}

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * The platform no longer has the message an action named: deleted there, or
 * never there under that id. Narrow on purpose, per platform:
 * - Telegram: the Bot API's own description, which TelegramClient puts in
 *   its BadRequest ("tg.<method> failed: Bad Request: message to delete not
 *   found", "… message to edit not found", "… message to react not found",
 *   "… MESSAGE_ID_INVALID").
 * - Discord: discord.js's DiscordAPIError, code 10008 Unknown Message or an
 *   HTTP 404. Our own NotFoundException is never one.
 */
const TELEGRAM_MESSAGE_GONE =
  /message to (?:delete|edit|react) not found|MESSAGE_ID_INVALID/i;
const DISCORD_UNKNOWN_MESSAGE = 10008;

export function isPlatformMessageGone(platform: string, err: unknown): boolean {
  if (platform === 'telegram') {
    return TELEGRAM_MESSAGE_GONE.test(messageOf(err));
  }
  if (platform === 'discord') {
    if (err instanceof HttpException || typeof err !== 'object' || !err) {
      return false;
    }
    const { code, status } = err as { code?: unknown; status?: unknown };
    return code === DISCORD_UNKNOWN_MESSAGE || status === 404;
  }
  return false;
}

/** A react or edit named a message the platform no longer has: retrying cannot help. */
export class PlatformMessageGoneError extends InboxSendError {
  constructor(platformLabel: string) {
    super(HttpStatus.BAD_REQUEST, {
      code: 'PLATFORM_ERROR',
      message: `That message is no longer on ${platformLabel}.`,
      retryable: false,
    });
  }
}

const AUTH_FAILURE = /token|expired|revoked|unauthori[sz]ed|401|reconnect/i;
// Whole words / known phrases only: a bare /rate/ also matches "generate"
// and "moderate".
const RATE_LIMIT = /\brate[- ]limit|too many requests|\b429\b/i;

export interface ToSendErrorOptions {
  /**
   * The error was raised by a platform call or by resolving the channel token
   * (not by this service's own validation). HttpExceptions are then
   * reclassified by message, because platform services throw BadRequest for
   * what is really a platform failure. Only deliberate refusals survive: an
   * InboxSendError, a 404, a plan-locked 403 and a 400 that carries `reason`.
   */
  fromPlatform?: boolean;
}

function isDeliberate(err: HttpException): boolean {
  if (err instanceof InboxSendError) return true;
  if (err instanceof NotFoundException || err instanceof ForbiddenException) {
    return true;
  }
  const body = err.getResponse();
  return typeof body === 'object' && body !== null && 'reason' in body;
}

/**
 * Maps whatever a send or platform call threw onto the contract's failure
 * shape. HTTP exceptions the service raised on purpose (404, 400, the
 * REPLIED_FIRST 409, an InboxSendError such as ReplyWindowClosedError) pass
 * through unchanged.
 */
export function toSendError(
  err: unknown,
  opts: ToSendErrorOptions = {},
): unknown {
  if (err instanceof HttpException) {
    if (!opts.fromPlatform || isDeliberate(err)) return err;
  }

  const message = messageOf(err);
  if (err instanceof ChannelNotConnectedError || AUTH_FAILURE.test(message)) {
    return new InboxSendError(HttpStatus.CONFLICT, {
      code: 'CHANNEL_DISCONNECTED',
      message,
      retryable: false,
    });
  }
  if (RATE_LIMIT.test(message)) {
    return new InboxSendError(HttpStatus.TOO_MANY_REQUESTS, {
      code: 'RATE_LIMITED',
      message,
      retryable: true,
    });
  }
  return new InboxSendError(HttpStatus.BAD_GATEWAY, {
    code: 'PLATFORM_ERROR',
    message,
    retryable: true,
  });
}

/**
 * Runs a send or platform step and rethrows whatever it throws as the
 * contract's failure shape. `onError` sees the raw error first (logging).
 */
export async function withSendError<T>(
  fn: () => Promise<T>,
  onError?: (err: unknown) => void,
  opts?: ToSendErrorOptions,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    onError?.(err);
    throw toSendError(err, opts);
  }
}
