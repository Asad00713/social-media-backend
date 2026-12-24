// What the WhatsApp campaign routes return. Type-only module.
// Mirrored by the frontend; change both together.

import type {
  AudienceKind,
  AudienceMode,
  EarlierGroup,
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
