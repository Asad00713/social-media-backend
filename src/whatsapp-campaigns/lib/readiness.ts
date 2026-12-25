// Whether a campaign can go, and what stops it. The same rules at launch, at
// the first message, before every batch and when it is resumed.

import type {
  PauseReason,
  WaSendMode,
} from '../../drizzle/schema/whatsapp-campaigns.schema';
import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import { toUiStatus } from '../../whatsapp-templates/lib/template-status';
import { localDateOf } from '../../planner/lib/workspace-time';
import type { MessageRules } from '../types/message-rules';
import { messageIssues, offerEndOf } from './value-rules';

export type TemplateState =
  | 'ok'
  /** Meta is still reading it: the campaign waits. */
  | 'review'
  | Extract<
      PauseReason,
      'template_paused' | 'template_disabled' | 'template_missing'
    >;

export function templateStateOf(
  template: WhatsAppMessageTemplate | null,
): TemplateState {
  if (!template) return 'template_missing';
  if (template.status.toUpperCase() === 'APPROVED') return 'ok';
  switch (toUiStatus(template.status)) {
    case 'in_review':
      return 'review';
    case 'paused':
      return 'template_paused';
    case 'disabled':
      return 'template_disabled';
    default:
      return 'template_missing';
  }
}

export function hasOfferEnded(
  rules: MessageRules,
  now: Date,
  timeZone: string,
): boolean {
  const end = offerEndOf(rules);
  return (
    (end.on !== null && localDateOf(now, timeZone) > end.on) ||
    (end.at !== null && now >= end.at)
  );
}

/**
 * Lists fill up after the yes, and people who joined them are welcome. Many
 * more than were confirmed cost money nobody agreed to: then it is asked again.
 */
export const hasOutgrown = (people: number, confirmed: number): boolean =>
  people > confirmed * 1.25 + 50;

export type ReadyProblem =
  | 'number'
  | 'message'
  | 'template'
  | 'blanks'
  | 'people'
  | 'time'
  | 'time_passed'
  | 'offer_ended';

export interface ReadyMessage {
  template: WhatsAppMessageTemplate | null;
  rules: MessageRules;
  /** How long after the campaign's own moment it goes, at the earliest. */
  afterMs: number;
}

const DAY_MS = 86_400_000;

/** The messages from position `from` on, each with its own moment. */
export function readyMessages(
  messages: {
    message: { position: number; rules: MessageRules; gapDays: number | null };
    template: WhatsAppMessageTemplate | null;
  }[],
  from = 1,
): ReadyMessage[] {
  let afterMs = 0;
  return messages
    .filter(({ message }) => message.position >= from)
    .map(({ message, template }, i) => {
      if (i > 0) afterMs += (message.gapDays ?? 0) * DAY_MS;
      return { template, rules: message.rules, afterMs };
    });
}

export interface ReadyInput {
  channelId: number | null;
  /** Those that still have someone to go to. */
  messages: ReadyMessage[];
  people: number;
  timeZone: string;
  /** Left out once the campaign has started: its time no longer matters. */
  when?: {
    sendMode: WaSendMode | null;
    startAt: Date | null;
    /** A repeat's first time; null when its end comes before it. */
    repeat: { isSet: boolean; firstAt: Date | null };
  };
}

export function readyProblems(i: ReadyInput, now: Date): ReadyProblem[] {
  const problems: ReadyProblem[] = [];
  if (i.channelId === null) problems.push('number');
  if (i.messages.some((m) => !m.template)) problems.push('message');
  const chosen = i.messages.flatMap(({ template, rules }) =>
    template ? [{ template, rules }] : [],
  );
  const isBad = (t: WhatsAppMessageTemplate) =>
    !['ok', 'review'].includes(templateStateOf(t));
  if (chosen.some((m) => isBad(m.template))) problems.push('template');
  if (chosen.some((m) => messageIssues(m.template, m.rules).length > 0)) {
    problems.push('blanks');
  }
  if (i.people === 0) problems.push('people');
  let goesAt = now;
  if (i.when) {
    const { sendMode, startAt, repeat } = i.when;
    if (sendMode === 'repeat') {
      if (!repeat.isSet) problems.push('time');
      else if (!repeat.firstAt) problems.push('time_passed');
      else goesAt = repeat.firstAt;
    } else if (sendMode !== 'now' && !(sendMode === 'later' && startAt)) {
      problems.push('time');
    } else if (sendMode === 'later' && startAt! <= now) {
      problems.push('time_passed');
    } else if (sendMode === 'later') {
      goesAt = startAt!;
    }
  }
  const hasEnded = (m: ReadyMessage) =>
    hasOfferEnded(m.rules, new Date(goesAt.getTime() + m.afterMs), i.timeZone);
  if (i.messages.some(hasEnded)) problems.push('offer_ended');
  return problems;
}
