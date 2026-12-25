// What the WhatsApp campaign routes return. Type-only module.
// Mirrored by the frontend; change both together.

import type {
  AudienceKind,
  AudienceMode,
  EarlierGroup,
  PauseReason,
  QuietHours,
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
  /** Null while nobody gets it. */
  cost: CampaignCost | null;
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

export interface CampaignReportDto {
  status: string;
  startedAt: string | null;
  /** Set when a person ended it early. */
  stoppedAt: string | null;
  pause: {
    reason: PauseReason;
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
  people: PeopleCounts;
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
