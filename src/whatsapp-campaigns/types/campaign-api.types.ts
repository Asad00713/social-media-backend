// What the WhatsApp campaign routes return. Type-only module.
// Mirrored by the frontend; change both together.

import type {
  AudienceKind,
  AudienceMode,
  EarlierGroup,
  FollowUpGroup,
  PauseReason,
  QuietHours,
  Repeat,
  WaSendMode,
} from '../../drizzle/schema/whatsapp-campaigns.schema';
import type { QualityLevel } from '../../inbox/whatsapp-new-message/messaging-health';
import type { SendIssue } from '../../whatsapp-templates/lib/template-send';
import type {
  PreviewModel,
  TemplateLanguage,
} from '../../whatsapp-templates/types/template-api.types';
import type {
  TemplateSpec,
  TemplateType,
} from '../../whatsapp-templates/types/template-spec.types';
import type { FollowUpPeople } from '../follow-up.queries';
import type { AudienceSummary, LeftOutReason } from '../lib/audience';
import type { DayPlan } from '../lib/day-plan';
import type { CampaignCost } from '../lib/rate-card';
import type { ReadyProblem } from '../lib/readiness';
import type { NotDelivered } from '../lib/report';
import type {
  CampaignEventDto,
  PeopleCounts,
  ReportDay,
  ResultPerson,
} from '../report.queries';
import type { MessageRules } from './message-rules';

/** Editing and deleting a template belong to the Library. */
export interface CampaignTemplateDto extends Omit<
  TemplateLanguage,
  'canEdit' | 'canDelete'
> {
  name: string;
  type: TemplateType;
  spec: TemplateSpec | null;
  preview: PreviewModel;
}

export interface CampaignMessageDto {
  id: string;
  position: number;
  /** Days after the person got the message before; null on the first. */
  gapDays: number | null;
  /** Never to people who replied or asked to stop; null on the first. */
  goesTo: FollowUpGroup | null;
  /** Null until one is chosen, or when the chosen one was deleted. */
  template: CampaignTemplateDto | null;
  rules: MessageRules;
  /** What still has to be filled in. */
  issues: SendIssue[];
}

interface UserRef {
  id: string;
  name: string | null;
}

export interface CampaignApprovalDto {
  state: 'asked' | 'approved' | 'sent_back';
  askedBy: UserRef | null;
  askedAt: string | null;
  note: string | null;
  /** Null = any Owner or Admin. */
  approver: UserRef | null;
  remindedAt: string | null;
  decidedBy: UserRef | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface WhatsAppCampaignDto {
  id: string;
  name: string;
  status: string;
  createdById: string;
  createdAt: string;
  updatedAt: string;
  wabaId: string;
  /** Null when the number was disconnected. */
  number: { channelId: number; name: string; phone: string | null } | null;
  /** The workspace's zone: the start and the quiet hours are read in it. */
  timezone: string;
  sendMode: WaSendMode | null;
  startAt: string | null;
  /** Kept while another way of sending is chosen. */
  repeat: Repeat | null;
  /** The next time of a launched repeat. */
  nextAt: string | null;
  quietHours: QuietHours;
  /** Null = people messaged recently are not left out. */
  skipRecentDays: number | null;
  approval: CampaignApprovalDto | null;
  /** How many were confirmed at launch; 0 in a draft. */
  plannedPeople: number;
  /** The list was made and the first message went: it can't be edited now. */
  startedAt: string | null;
  /** Whoever would get the offer after it ended is left out. Decided at launch. */
  isLeavingOutLate: boolean;
  /** It was moved before the others that share its daily limit. */
  isFirst: boolean;
  messages: CampaignMessageDto[];
}

/** One chosen list. All hand-picked contacts are one entry. */
export interface CampaignListDto {
  id: string;
  mode: AudienceMode;
  kind: AudienceKind;
  tag: string | null;
  importId: string | null;
  campaignId: string | null;
  group: EarlierGroup | null;
  /** The tag, the file's name or the campaign's name; null for picks. */
  label: string | null;
  /** When the file was imported. */
  importedAt: string | null;
  people: number;
}

export interface CampaignSummaryDto {
  lists: CampaignListDto[];
  audience: AudienceSummary;
  /**
   * Names exactly the people left out for a missing opt-in, on this number.
   * Sent back when they are confirmed; null when there is nobody to confirm.
   */
  optInToken: string | null;
  /** Of the first message, or of one time. Null while nobody gets it. */
  cost: CampaignCost | null;
  /**
   * The most it can cost: everyone gets every follow-up, or every time of the
   * repeat goes to as many people. The same as `cost` for a single message.
   */
  costUpTo: number | null;
  /** The most people each message goes to, if nobody replies. */
  messages: {
    id: string;
    position: number;
    people: number;
    cost: CampaignCost | null;
  }[];
  /** Null unless it repeats and an end is chosen. */
  repeat: {
    /** Times still to come. */
    times: number;
    /** The day of the last one. */
    endsOn: string | null;
    /** The next four. */
    next: { number: number; at: string }[];
    /** Times after the offer in the message has ended: it pauses at the first. */
    afterOffer: number;
  } | null;
  quality: QualityLevel;
  limit: {
    /** False when Meta did not tell: then there is no day plan either. */
    isKnown: boolean;
    /** Null = unlimited, or not known. */
    perDay: number | null;
  };
  /** This workspace's campaigns that go before this one and use its limit. */
  sharesLimitWith: { campaignId: string; name: string; people: number }[];
  /** When it would start, also while Meta hasn't told the limit. */
  startsAt: string;
  /** `startsAt` is later than asked: the quiet hours come first. */
  isMovedByQuietHours: boolean;
  plan: DayPlan | null;
}

export interface CampaignPersonDto {
  contactId: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  /** The lists this person is in, by label; null = picked by hand. */
  from: (string | null)[];
  /** Null = gets the message. */
  reason: LeftOutReason | null;
}

export interface CampaignPeopleDto {
  items: CampaignPersonDto[];
  total: number;
}

export interface UsedFileDto {
  importId: string;
  fileName: string;
  importedAt: string;
  people: number;
}

export interface EarlierCampaignDto {
  campaignId: string;
  name: string;
  firstSentAt: string;
  lastSentAt: string;
  groups: Record<EarlierGroup, number>;
}

export interface CampaignReadyDto {
  problems: ReadyProblem[];
  people: number;
  /** Meta is still reading the message: the campaign waits for it. */
  isInReview: boolean;
  isQuietNow: boolean;
  /** `unknown`: Meta didn't tell. Never shown as fine. */
  payment: 'ready' | 'refused' | 'unknown';
  /** Who can say yes. */
  approvers: UserRef[];
}

export interface CampaignMessageReportDto {
  id: string;
  position: number;
  gapDays: number | null;
  goesTo: FollowUpGroup | null;
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  /** In line now. People whose turn is days away are in `group.gets`. */
  waiting: number;
  failed: number;
  firstSentAt: string | null;
  lastSentAt: string | null;
  /** When the next person's turn comes; null when nobody is left. */
  nextAt: string | null;
  /** Null when Meta didn't tell or they can't be told apart. */
  clicks: number | null;
  cost: { usd: number; perReply: number | null; perClick: number | null };
  /** "Who gets message 2"; null for the first. */
  group: FollowUpPeople | null;
}

export interface CampaignReportDto {
  status: string;
  startedAt: string | null;
  /** Set when a person ended it early. */
  stoppedAt: string | null;
  /** Set when this is the report of one time of a repeat. */
  time: { id: string; number: number; plannedAt: string } | null;
  pause: {
    reason: PauseReason;
    /** The message it is about; null = the first one, or all of them. */
    messageId: string | null;
    at: string | null;
    until: string | null;
    /** Meta's error code, when there is one. */
    code: number | null;
    allowedAgainAt: string | null;
    /** Meta's first or second pause of this message; null when it didn't say. */
    nth: 1 | 2 | null;
    /** The first person who asked for no more offers. */
    firstStopAt: string | null;
    /** People who got another campaign in the two weeks before, and how many days before. */
    earlierMessage: { people: number; days: number } | null;
  } | null;
  /** One per message: someone with a follow-up counts twice. */
  people: PeopleCounts;
  /** Different people it reached. */
  peopleReached: number;
  /** In order; one entry in a campaign without follow-ups. */
  messages: CampaignMessageReportDto[];
  /** People who wrote back and wait for an answer. */
  replies: { waiting: number; firstClosesAt: string | null };
  /** `others`: people other campaigns on the same daily limit reach that day. */
  days: (ReportDay & { others: number })[];
  /** This workspace's campaigns among those others, with their people on these days. */
  sharing: { campaignId: string; name: string; people: number }[];
  /** Today in the workspace's zone (yyyy-MM-dd). */
  today: string;
  /** When the next messages go; null while they are going, or none are left. */
  nextAt: string | null;
  notDelivered: NotDelivered[];
  /** How many read it in each hour of the day, 0 to 23. */
  readByHour: number[];
  /** Link clicks; null when Meta didn't tell or they can't be told apart. */
  clicks: number | null;
  /** An estimate, for delivered messages: Meta bills only those. */
  cost: { usd: number; perReply: number | null; perClick: number | null };
  events: CampaignEventDto[];
}

export interface CampaignTimeDto {
  id: string;
  /** 1 for the first; a skipped one keeps its number. */
  number: number;
  plannedAt: string;
  startedAt: string | null;
  /**
   * `skipped`: by a person. `missed`: its moment passed while the campaign
   * couldn't go. `nobody`: nobody could get it.
   */
  state:
    | 'next'
    | 'planned'
    | 'sending'
    | 'sent'
    | 'skipped'
    | 'missed'
    | 'nobody';
  /** What it says; of one to come, the last one's until it is changed. */
  rules: MessageRules;
  /** One to come that was given its own words or picture. */
  isChanged: boolean;
  /** Null before it starts. */
  people: Pick<PeopleCounts, 'total' | 'reached' | 'read' | 'replied'> | null;
}

export interface CampaignTimesDto {
  /** All of them, from the first to the last. */
  total: number;
  /** In order: those that went, were skipped, and the next one. */
  items: CampaignTimeDto[];
  /** After those; each can be changed once it is the next one. */
  later: { number: number; plannedAt: string }[];
}

export interface CampaignResultsDto {
  items: ResultPerson[];
  total: number;
  /** Send it back with the next page: the order then stays as it was. */
  asOf: string;
}

export interface ChatOffersDto {
  /** Null while they still get offers. */
  stop: {
    how: 'meta' | 'typed' | 'manual';
    at: string;
    /** The reply that said so. */
    messageId: string | null;
    canUndo: boolean;
  } | null;
  /** Replies that may mean "stop"; a person decides. */
  questions: { id: string; messageId: string }[];
}
