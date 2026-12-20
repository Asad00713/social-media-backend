// Starting a WhatsApp chat with someone new: find the chat a typed number
// already has, record the person's opt-in, list contacts to pick from, and
// read the number's limits from Meta.
//
// Hand-rolled on purpose (no package applies): our own thread keys, our own
// tables and our own consent rule.
//
// Privacy: a typed number never reaches a log line or an error message. Logs
// carry only the channel id, and an unexpected failure (a database error's
// text carries its query parameters) is replaced by a plain 500.

import {
  HttpException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { ChannelResponseDto } from '../../channels/dto/channel.dto';
import { ChannelService } from '../../channels/services/channel.service';
import { WhatsAppService } from '../../channels/services/whatsapp.service';
import { isMetaGraphError } from '../../channels/services/meta-graph';
import { parseWhatsAppNumber } from '../../whatsapp-templates/lib/template-phone';
import { phoneNumberIdOf } from '../../whatsapp-templates/waba-resolver.service';
import { validationFailed } from '../../whatsapp-templates/whatsapp-template-errors';
import { WhatsAppContactConsentsRepository } from '../repositories/whatsapp-contact-consents.repository';
import { limitOf, qualityLevelOf } from './messaging-health';
import {
  CONTACTS_LIMIT,
  contactMatch,
  contactRowsOfNumber,
  inboxChats,
  lastSegmentOf,
  newestChatOf,
  savedContacts,
  workspaceContacts,
} from './new-message.queries';
import type {
  MessagingHealthDto,
  ResolveNewMessageResponse,
  WaContactItem,
  WaContactsResponse,
} from './new-message.types';

interface NewMessageTarget {
  channelId: number;
  phone: string;
}

/** A number checked against its channel: bare digits (no "+"). */
interface CheckedNumber {
  channel: ChannelResponseDto;
  pnid: string;
  digits: string;
}

export const HEALTH_TTL_MS = 5 * 60 * 1000;
export const HEALTH_CACHE_MAX = 500;

/** An error's name and database code: never its text, which may carry a number. */
const errName = (err: unknown): string => {
  if (!(err instanceof Error)) return 'unknown error';
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? `${err.name} ${code}` : err.name;
};

@Injectable()
export class WhatsAppNewMessageService {
  private readonly logger = new Logger(WhatsAppNewMessageService.name);
  private readonly healthCache = new Map<
    number,
    { at: number; value: MessagingHealthDto }
  >();

  /** The clock of the health cache. A field so a spec can move time. */
  now: () => number = () => Date.now();

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly channels: ChannelService,
    private readonly whatsapp: WhatsAppService,
    private readonly consents: WhatsAppContactConsentsRepository,
  ) {}

  /**
   * The chat a typed number already has, or the thread key its first message
   * goes to. Read-only: no write and no Meta call.
   */
  async resolve(
    workspaceId: string,
    i: NewMessageTarget,
  ): Promise<ResolveNewMessageResponse> {
    const { pnid, digits } = await this.checkNumber(workspaceId, i);
    return this.guarded(
      'Number lookup',
      i.channelId,
      'Couldn’t check this number. Try again.',
      async () => {
        const contacts = await contactRowsOfNumber(
          this.db,
          i.channelId,
          digits,
        );

        // A chat may be keyed by the number or by the person's business-scoped
        // id, which the Business app's contact links to the number.
        const keys = new Set([digits]);
        for (const c of contacts) if (c.userId) keys.add(c.userId);
        const threadKeys = [...keys].map((k) => `${i.channelId}:${pnid}:${k}`);

        const chat = await newestChatOf(
          this.db,
          workspaceId,
          i.channelId,
          threadKeys,
        );

        const liveName = contacts.find((c) => c.removedAt === null)?.fullName;
        const stored = await this.consents.find(i.channelId, digits);
        const consent = stored
          ? { at: stored.at.toISOString(), byUserId: stored.byUserId }
          : null;
        const conversationId = chat?.id ?? null;

        return {
          phone: `+${digits}`,
          // Bare digits: the send's consent check reads this last segment.
          threadKey: chat?.threadKey ?? `${i.channelId}:${pnid}:${digits}`,
          conversationId,
          name: chat?.participantName?.trim() || liveName?.trim() || null,
          consent,
          needsConsent: conversationId === null && consent === null,
        };
      },
    );
  }

  /** Records that `userId` confirmed the person agreed to WhatsApp messages. */
  async recordConsent(
    workspaceId: string,
    userId: string,
    i: NewMessageTarget,
  ): Promise<{ at: string; byUserId: string | null }> {
    const { digits } = await this.checkNumber(workspaceId, i);
    return this.guarded(
      'Consent write',
      i.channelId,
      'Couldn’t save that. Try again.',
      async () => {
        const stored = await this.consents.record({
          channelId: i.channelId,
          contactKey: digits,
          userId,
        });
        return { at: stored.at.toISOString(), byUserId: stored.byUserId };
      },
    );
  }

  /**
   * Up to 20 people to message: Inbox chats first (newest), then the
   * workspace's saved contacts, then Business-app contacts with a number (each
   * by name), without the numbers an earlier group already shows.
   */
  async contacts(
    workspaceId: string,
    channelId: number,
    q: string | undefined,
  ): Promise<WaContactsResponse> {
    await this.channelOf(workspaceId, channelId);
    const match = contactMatch(q);

    return this.guarded(
      'Contacts read',
      channelId,
      'Couldn’t load contacts. Try again.',
      async () => {
        const chats = await inboxChats(this.db, workspaceId, channelId, match);

        const items: WaContactItem[] = chats.map((c) => {
          const key = lastSegmentOf(c.threadKey);
          return {
            key: c.threadKey,
            name: c.name?.trim() || null,
            phone: /^\d+$/.test(key) ? `+${key}` : null,
            source: 'inbox',
            conversationId: c.id,
          };
        });
        if (items.length >= CONTACTS_LIMIT) return { items };

        // Each source lists up to 20 distinct numbers and drops only the ones
        // already shown above it, so 20 in all are still found when they exist.
        const covered = new Set(chats.map((c) => lastSegmentOf(c.threadKey)));

        const book = await workspaceContacts(this.db, workspaceId, match);
        for (const b of book) {
          if (items.length >= CONTACTS_LIMIT) break;
          const digits = (b.phoneE164 ?? '').slice(1);
          if (covered.has(digits)) continue;
          covered.add(digits);
          items.push({
            key: b.id,
            name: b.name?.trim() || null,
            phone: b.phoneE164,
            source: 'contacts',
            conversationId: null,
          });
        }
        if (items.length >= CONTACTS_LIMIT) return { items };

        const saved = await savedContacts(this.db, channelId, match);
        for (const s of saved) {
          if (items.length >= CONTACTS_LIMIT) break;
          if (
            covered.has(s.waId ?? '') ||
            (s.userId && covered.has(s.userId))
          ) {
            continue;
          }
          items.push({
            key: s.contactKey,
            name: s.fullName?.trim() || null,
            phone: `+${s.waId}`,
            source: 'business_app',
            conversationId: null,
          });
        }
        return { items };
      },
    );
  }

  /**
   * The number's quality rating and messaging limit, from Meta. Cached per
   * channel for 5 minutes; a failure is not cached.
   */
  async health(
    workspaceId: string,
    channelId: number,
  ): Promise<MessagingHealthDto> {
    const channel = await this.channelOf(workspaceId, channelId);
    const hit = this.healthCache.get(channelId);
    if (hit && this.now() - hit.at <= HEALTH_TTL_MS) return hit.value;

    const accessToken = await this.channels.getAccessToken(
      channelId,
      workspaceId,
    );
    let raw: Awaited<ReturnType<WhatsAppService['getMessagingHealth']>>;
    try {
      raw = await this.whatsapp.getMessagingHealth(
        accessToken,
        phoneNumberIdOf(channel),
      );
    } catch (err) {
      const why = isMetaGraphError(err)
        ? `Meta ${err.code ?? err.httpStatus}`
        : errName(err);
      this.logger.warn(
        `Messaging health read failed for channel ${channelId} (${why})`,
      );
      throw new HttpException(
        { code: 'PLATFORM_ERROR', message: 'Couldn’t load limits from Meta.' },
        502,
      );
    }

    const limit = raw.limitFieldSupported ? limitOf(raw.messagingLimit) : null;
    const value: MessagingHealthDto = {
      quality: {
        rating: raw.qualityRating,
        level: qualityLevelOf(raw.qualityRating),
      },
      limit,
      limitAvailable: limit !== null,
      fetchedAt: new Date(this.now()).toISOString(),
    };
    this.remember(channelId, value);
    return value;
  }

  private remember(channelId: number, value: MessagingHealthDto): void {
    // Re-inserting moves the key to the end, so the first key is the oldest.
    this.healthCache.delete(channelId);
    this.healthCache.set(channelId, { at: this.now(), value });
    while (this.healthCache.size > HEALTH_CACHE_MAX) {
      const oldest = this.healthCache.keys().next().value as number;
      this.healthCache.delete(oldest);
    }
  }

  /** This workspace's WhatsApp channel, or 404. */
  private async channelOf(
    workspaceId: string,
    channelId: number,
  ): Promise<ChannelResponseDto> {
    const channels = await this.channels.getWorkspaceChannels(workspaceId, {
      platform: 'whatsapp',
    });
    const channel = channels.find((c) => Number(c.id) === channelId);
    if (!channel) throw new NotFoundException('Channel not found in workspace');
    return channel;
  }

  /** The channel, its phone number id and the typed number's bare digits. */
  private async checkNumber(
    workspaceId: string,
    i: NewMessageTarget,
  ): Promise<CheckedNumber> {
    const channel = await this.channelOf(workspaceId, i.channelId);
    const own = String(channel.metadata?.displayPhoneNumber ?? '').replace(
      /\D/g,
      '',
    );
    const isOwn = (digits: string) => own !== '' && digits === own;
    // Checked before validity too: Meta's test numbers (555-07xx) are not
    // valid numbers, and the owner who types their own deserves this answer.
    const typed = i.phone.trim();
    if (typed.startsWith('+') && isOwn(typed.replace(/\D/g, ''))) {
      throw this.phoneSelf();
    }
    const parsed = parseWhatsAppNumber(i.phone);
    if (!parsed.ok) {
      throw validationFailed([
        {
          path: 'phone',
          rule: 'phone.invalid',
          message: 'Enter a valid phone number with its country code.',
        },
      ]);
    }
    const digits = parsed.e164.slice(1);
    if (isOwn(digits)) throw this.phoneSelf();
    return { channel, pnid: phoneNumberIdOf(channel), digits };
  }

  private phoneSelf(): HttpException {
    return validationFailed([
      {
        path: 'phone',
        rule: 'phone.self',
        message:
          'That’s your own WhatsApp number. Enter the customer’s number.',
      },
    ]);
  }

  /**
   * Runs `fn`; an unexpected failure is logged with the channel id only and
   * becomes a plain 500, so no number (a query parameter) leaves in its text.
   */
  private async guarded<T>(
    what: string,
    channelId: number,
    message: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.error(
        `${what} failed for channel ${channelId} (${errName(err)})`,
      );
      throw new InternalServerErrorException(message);
    }
  }
}
