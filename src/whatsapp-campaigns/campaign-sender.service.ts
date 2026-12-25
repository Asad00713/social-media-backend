// Sends one number's campaigns: ten people a second, checked again before
// every ten. Claim, send, write down what Meta said, put it in the Inbox.

import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { ChannelResponseDto } from '../channels/dto/channel.dto';
import { ChannelService } from '../channels/services/channel.service';
import { isMetaGraphError } from '../channels/services/meta-graph';
import { WhatsAppService } from '../channels/services/whatsapp.service';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { whatsappMessageTemplates } from '../drizzle/schema/whatsapp-templates.schema';
import { errName } from '../inbox/contacts/contact-errors';
import { TemplateImageService } from '../media/template-image.service';
import {
  loadWorkspaceTimezone,
  zonedClock,
} from '../planner/lib/workspace-time';
import { compileSendComponents } from '../whatsapp-templates/lib/template-send';
import { phoneNumberIdOf } from '../whatsapp-templates/waba-resolver.service';
import { CampaignAccountService } from './campaign-account.service';
import { CampaignChatsService } from './campaign-chats.service';
import { CampaignRunService } from './campaign-run.service';
import { loadCampaign, loadMessages } from './campaign.repository';
import { hhmm, isQuiet } from './lib/day-plan';
import { hasOfferEnded, templateStateOf } from './lib/readiness';
import {
  MAX_TRIES,
  nextTryAt,
  outcomeOfError,
  type SendOutcome,
} from './lib/send-outcome';
import { resolveValues } from './lib/value-rules';
import { skipWaiting } from './run.queries';
import { saveStop } from './signal.queries';
import {
  claimPeople,
  nextMessage,
  saveAccepted,
  saveRefused,
  type AcceptedSend,
  type ClaimedPerson,
  type NextMessage,
  type RefusedSend,
} from './sender.queries';
import type { MessageRules } from './types/message-rules';

const BATCH_MS = 1000;
const REST_MS = 60_000;
/** This many refused with one code we don't know, and nobody accepted. */
const SAME_REFUSAL = 5;
const BAD_PARAMETER = 100;

type Attempt =
  | { person: ClaimedPerson; accepted: AcceptedSend }
  | { person: ClaimedPerson; outcome: SendOutcome };

/** `held`: this message can't go now. `rest`: the number can't. */
type BatchResult = 'sent' | 'held' | 'rest';

/** What one run keeps instead of asking again every second. */
interface Run {
  channelId: number;
  tokens: Map<string, { channel: ChannelResponseDto; token: string }>;
  links: Map<string, string>;
}

@Injectable()
export class CampaignSenderService {
  private readonly logger = new Logger(CampaignSenderService.name);
  /** Meta refused our tag on this process once: receipts are matched by id. */
  private isTagRefused = false;

  /** Fields so a spec can move time. */
  now: () => Date = () => new Date();
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly channels: ChannelService,
    private readonly whatsapp: WhatsAppService,
    private readonly accounts: CampaignAccountService,
    private readonly runs: CampaignRunService,
    private readonly chats: CampaignChatsService,
    private readonly images: TemplateImageService,
  ) {}

  /** Until nobody is due, the number has to rest, or `shouldStop`. */
  async run(channelId: number, shouldStop: () => boolean): Promise<void> {
    const run: Run = { channelId, tokens: new Map(), links: new Map() };
    const held: string[] = [];
    while (!shouldStop()) {
      const next = await nextMessage(this.db, channelId, held);
      if (!next) return;
      const startedAt = Date.now();
      const result = await this.batch(run, next);
      if (result === 'rest') return;
      if (result === 'held') held.push(next.messageId);
      else await this.sleep(Math.max(0, BATCH_MS - (Date.now() - startedAt)));
    }
  }

  private async batch(run: Run, next: NextMessage): Promise<BatchResult> {
    const { id, workspaceId, messageId } = next;
    const now = this.now();
    const [loaded, messages, timeZone] = await Promise.all([
      loadCampaign(this.db, workspaceId, id),
      loadMessages(this.db, id),
      loadWorkspaceTimezone(this.db, workspaceId),
    ]);
    const { wa } = loaded;
    const mine = messages.find((m) => m.message.id === messageId);
    if (!mine) return 'held';
    const { template } = mine;
    const { rules, updatedAt: writtenAt } = mine.message;

    const state = templateStateOf(template);
    if (state === 'review') return 'held';
    if (state !== 'ok' || !template) {
      await this.runs.pause(
        id,
        {
          reason: state === 'ok' ? 'template_missing' : state,
          messageId,
          until: template?.pausedUntil,
        },
        now,
      );
      return 'held';
    }
    if (hasOfferEnded(rules, now, timeZone)) {
      if (wa.leaveOutLate)
        await skipWaiting(this.db, id, 'offer_ended', { messageId, writtenAt });
      else await this.runs.pause(id, { reason: 'offer_ended', messageId }, now);
      return 'held';
    }
    const isQuietOff = wa.quietOffUntil !== null && wa.quietOffUntil > now;
    if (
      !isQuietOff &&
      isQuiet(hhmm(zonedClock(now, timeZone)), wa.quietHours)
    ) {
      return 'held';
    }
    const number = await this.numberOf(run, workspaceId, wa.wabaId);
    if (!number) {
      await this.runs.pause(id, { reason: 'number' }, now);
      return 'held';
    }

    const isMarketing = template.category !== 'UTILITY';
    const claim = await claimPeople(
      this.db,
      {
        campaignId: id,
        messageId,
        writtenAt,
        isFollowUp: mine.message.position > 1,
        channelId: run.channelId,
        wabaId: wa.wabaId,
        templateId: template.id,
        isMarketing,
        skipRecentDays: wa.skipRecentDays,
      },
      now,
    );
    if (claim.is === 'full') return 'rest';
    if (claim.is === 'changed') return 'sent';
    if (claim.is !== 'claimed') return 'held';
    if (claim.people.length === 0) return 'sent';

    const ready = await this.withSendableLink(run, rules);
    const attempts = await Promise.all(
      claim.people.map((person): Promise<Attempt> => {
        const { components, issues } = compileSendComponents(
          template,
          resolveValues(ready, person, template.language),
        );
        if (issues.length > 0) {
          return Promise.resolve({
            person,
            outcome: { kind: 'failed', reason: 'values', code: null },
          });
        }
        return this.send(number, person, {
          name: template.name,
          language: template.language,
          components,
          isMarketing,
        });
      }),
    );
    const result = await this.save(next, wa.wabaId, attempts);

    const people = attempts.flatMap((a) => {
      if (!('accepted' in a)) return [];
      const sentAt = result.sentAt.get(a.person.id);
      if (!sentAt) return [];
      const { id: recipientId, phone, name, email } = a.person;
      const { messageId, waId } = a.accepted;
      return [{ recipientId, phone, name, email, messageId, waId, sentAt }];
    });
    if (people.length > 0) {
      await this.chats.write(loaded, number.channel, template, ready, people);
      await this.db
        .update(whatsappMessageTemplates)
        .set({ lastSentAt: now, lastSentByUserId: wa.launchedByUserId })
        .where(eq(whatsappMessageTemplates.id, template.id));
    }
    return result.next;
  }

  private async send(
    number: { channel: ChannelResponseDto; token: string },
    person: ClaimedPerson,
    message: {
      name: string;
      language: string;
      components: Record<string, unknown>[];
      isMarketing: boolean;
    },
  ): Promise<Attempt> {
    const call = (tag?: string) =>
      this.whatsapp.sendCampaignTemplate(
        number.token,
        phoneNumberIdOf(number.channel),
        { ...message, to: person.phone.slice(1), tag },
      );
    try {
      let answer: Awaited<ReturnType<typeof call>>;
      try {
        answer = await call(this.isTagRefused ? undefined : person.id);
      } catch (err) {
        if (this.isTagRefused || !isAboutTag(err)) throw err;
        this.isTagRefused = true;
        this.logger.warn('Meta refuses the message tag; sending without it');
        answer = await call();
      }
      if (answer.messageId === null) {
        return { person, outcome: { kind: 'unclear' } };
      }
      return {
        person,
        accepted: {
          id: person.id,
          messageId: answer.messageId,
          waId: answer.waId,
          isHeld: answer.isHeld,
          at: this.now(),
        },
      };
    } catch (err) {
      return { person, outcome: outcomeOfError(err) };
    }
  }

  private async save(
    { id: campaignId, messageId }: NextMessage,
    wabaId: string,
    attempts: Attempt[],
  ): Promise<{ next: BatchResult; sentAt: Map<string, Date> }> {
    const now = this.now();
    const accepted = attempts.flatMap((a) =>
      'accepted' in a ? [a.accepted] : [],
    );
    const refused = attempts.flatMap((a) => ('outcome' in a ? [a] : []));
    const sentAt = await saveAccepted(this.db, accepted);

    const everyone = accepted.length === 0 ? sameRefusal(refused) : null;
    const pause =
      everyone ??
      refused
        .map((r) => r.outcome)
        .find((o): o is PauseOutcome => o.kind === 'pause') ??
      null;
    await saveRefused(
      this.db,
      campaignId,
      refused.map(({ person, outcome }) =>
        refusalOf(person, everyone ?? outcome, now),
      ),
      now,
    );
    for (const { person, outcome } of refused) {
      if (outcome.kind !== 'failed' || outcome.reason !== 'opted_out') continue;
      await saveStop(this.db, {
        wabaId,
        phone: person.phone,
        how: 'meta',
        messageId: null,
        at: now,
      });
    }
    if (pause) {
      await this.runs.pause(
        campaignId,
        { reason: pause.reason, code: pause.code, messageId },
        now,
      );
      return { next: 'held', sentAt };
    }
    const isBusy = refused.some(
      ({ outcome: o }) => o.kind === 'wait' && o.scope === 'number',
    );
    return { next: isBusy ? 'rest' : 'sent', sentAt };
  }

  /** The number and its token; null when it can't send. */
  private async numberOf(run: Run, workspaceId: string, wabaId: string) {
    const known = run.tokens.get(workspaceId);
    if (known) return known;
    const channel = (
      await this.channels.getWorkspaceChannels(workspaceId, {
        platform: 'whatsapp',
        isActive: true,
      })
    ).find((c) => Number(c.id) === run.channelId);
    if (!channel) return null;
    let token: string;
    try {
      token = await this.channels.getAccessToken(run.channelId, workspaceId);
    } catch (err) {
      // Ours says the number must be connected again; anything else may pass.
      if (!(err instanceof HttpException)) throw err;
      this.logger.warn(
        `Number ${run.channelId} has no token (${errName(err)})`,
      );
      return null;
    }
    const number = { channel, token };
    run.tokens.set(workspaceId, number);
    await this.accounts.refresh({
      workspaceId,
      channelId: run.channelId,
      wabaId,
    });
    return number;
  }

  /** The picture as WhatsApp takes it, looked at once per run. */
  private async withSendableLink(
    run: Run,
    rules: MessageRules,
  ): Promise<MessageRules> {
    if (!rules.header || !('media' in rules.header)) return rules;
    const { link } = rules.header.media;
    let sendable = run.links.get(link);
    if (sendable === undefined) {
      sendable = await this.images.forTemplate(link);
      run.links.set(link, sendable);
    }
    return {
      ...rules,
      header: { media: { ...rules.header.media, link: sendable } },
    };
  }
}

type PauseOutcome = Extract<SendOutcome, { kind: 'pause' }>;

const isAboutTag = (err: unknown): boolean =>
  isMetaGraphError(err) &&
  err.code === BAD_PARAMETER &&
  err.message.includes('biz_opaque_callback_data');

/** A whole batch refused for one unknown reason is not about the people. */
function sameRefusal(refused: { outcome: SendOutcome }[]): PauseOutcome | null {
  if (refused.length < SAME_REFUSAL) return null;
  const codes = new Set(
    refused.map(({ outcome: o }) =>
      o.kind === 'failed' && o.reason === 'other' ? o.code : undefined,
    ),
  );
  const [code] = codes;
  return codes.size === 1 && typeof code === 'number'
    ? { kind: 'pause', reason: 'refused', code }
    : null;
}

function refusalOf(
  person: ClaimedPerson,
  outcome: SendOutcome,
  now: Date,
): RefusedSend {
  const base = {
    id: person.id,
    reason: null,
    code: 'code' in outcome ? outcome.code : null,
    nextTryAt: null,
    isUncounted: false,
    ledgerId: person.ledgerId,
  };
  switch (outcome.kind) {
    case 'unclear':
      // It may have gone: its place in the daily limit stays taken.
      return { ...base, state: 'checking', ledgerId: null };
    case 'failed':
      return { ...base, state: 'failed', reason: outcome.reason };
    case 'pause':
      return { ...base, state: 'waiting', isUncounted: true };
    case 'wait':
      return {
        ...base,
        state: 'waiting',
        isUncounted: true,
        nextTryAt: new Date(now.getTime() + REST_MS),
      };
    case 'retry':
      return person.attempts >= MAX_TRIES
        ? { ...base, state: 'failed', reason: 'temporary' }
        : {
            ...base,
            state: 'waiting',
            nextTryAt: nextTryAt(person.attempts, now),
          };
  }
}
