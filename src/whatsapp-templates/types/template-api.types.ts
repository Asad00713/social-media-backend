// The summary and detail shapes the backend reads out: spec §4 "Summary and detail shapes".
// Mirrors socialmedia-frontend src/features/whatsapp-templates/types/template-read.ts; change both together.
// Type-only module.

import type { WhatsAppTemplateEventType } from '../../drizzle/schema/whatsapp-template-records.schema';
import type {
  ButtonSpec,
  ParameterFormat,
  TemplateCategory,
  TemplateSpec,
  TemplateType,
} from './template-spec.types';

export type UiStatus =
  | 'draft'
  | 'submitting'
  | 'in_review'
  | 'active'
  | 'rejected'
  | 'paused'
  | 'disabled'
  | 'archived';
export type Quality = 'high' | 'medium' | 'low' | 'pending'; // GREEN, YELLOW, RED, UNKNOWN/null

export interface UserRef {
  id: string;
  name: string;
  avatarUrl: string | null;
}

export interface TemplateLanguage {
  // one row
  id: string; // our uuid
  language: string; // Meta code, "en_US"
  languageLabel: string; // "English (US)" — from the FE table; BE sends the code only (FE maps)
  status: string; // verbatim
  uiStatus: UiStatus;
  quality: Quality | null; // null for drafts/in review
  metaTemplateId: string | null;
  category: TemplateCategory; // Meta's returned category (or the chosen one for drafts)
  requestedCategory: TemplateCategory | null;
  rejection: {
    reason: string | null;
    label: string | null;
    recommendation: string | null;
  } | null;
  pausedUntil: string | null;
  pauseReason: string | null;
  disabledAt: string | null;
  submittedAt: string | null;
  lastEditedAt: string | null;
  lastEditedBy: UserRef | null;
  lastSentAt: string | null;
  lastSentBy: UserRef | null;
  canEdit:
    | { ok: true }
    | {
        ok: false;
        reason: 'IN_REVIEW' | 'OTHER_TYPE' | 'NO_ACCESS' | 'DELETING';
      };
  canDelete: { ok: true } | { ok: false; reason: 'DISABLED' | 'NO_ACCESS' };
  canSend: boolean; // status === 'APPROVED' (spec §3.2)
}

/** What the WhatsApp bubble draws; computed server-side from spec. */
export interface PreviewModel {
  header:
    | { kind: 'text'; text: string }
    | {
        kind: 'image' | 'video' | 'document';
        url: string | null;
        name?: string;
      }
    | { kind: 'location'; name: string | null; address: string | null }
    | null;
  body: string; // samples substituted; FE renders *bold* etc.
  footer: string | null;
  buttons: { type: ButtonSpec['type']; text: string }[];
  cards:
    | {
        header: { kind: 'image' | 'video'; url: string | null };
        body: string | null;
        buttons: { type: string; text: string }[];
      }[]
    | null;
  callPermission: boolean;
}

export interface TemplateGroupSummary {
  // one Library card / table row
  key: string; // `${wabaId}:${name}` (stable, URL-safe after encodeURIComponent)
  primaryId: string; // id of the primary language row (earliest created)
  wabaId: string;
  name: string; // slug; drafts may be '' until typed
  title: string | null;
  category: TemplateCategory; // primary row's
  type: TemplateType;
  uiStatus: UiStatus; // primary row's (chips and filters use this)
  quality: Quality | null; // primary row's
  languages: { id: string; language: string; uiStatus: UiStatus }[];
  preview: PreviewModel; // primary row, samples filled (for the card bubble)
  lastEditedAt: string | null;
  createdAt: string;
  insights7d: { sent: number; readRate: number | null } | null; // null until BE-4 / insights off
  // not in spec §4: the primary row's Meta id, for "Copy Meta ID" on the card menu.
  metaTemplateId: string | null;
}

export interface InsightsBlock {
  state: 'on' | 'off' | 'unavailable';
  sent?: number;
  delivered?: number;
  read?: number;
  clicked?: number;
  windowDays: 7;
}

export interface TemplateLanguageDetail extends TemplateLanguage {
  type: TemplateType;
  parameterFormat: ParameterFormat | null;
  spec: TemplateSpec | null; // null only for OTHER types we can't parse
  components: unknown[]; // Meta's, verbatim (read-only)
  ttlSeconds: number | null;
  origin: {
    kind: 'inbox_reply';
    threadKey: string;
    contactName: string;
  } | null;
  lastSubmitError: { code: string; message: string; at: string } | null;
  editQuota: EditQuota | null; // APPROVED only
  history: {
    type: string;
    label: string;
    at: string;
    actor: UserRef | null;
    detail: string | null;
    glyph: UiStatus | 'warn';
  }[];
  insights: InsightsBlock | null; // BE-4
  // not in spec §4: the autosave version of a draft (§5.5 `draftVersion`), sent back on every draft write.
  draftVersion: number;
}

export interface TemplateGroupDetail {
  key: string;
  wabaId: string;
  name: string;
  title: string | null;
  account: { wabaId: string; name: string | null };
  languages: TemplateLanguageDetail[]; // ordered: primary first, then by created
}

/** The `type` column of `whatsapp_template_events`. Derived from the schema's
 *  list so there is ONE list of event types, not two. */
export type TemplateEventType = WhatsAppTemplateEventType;

/** One failed rule, as 422 VALIDATION_FAILED reports it (spec 5.0). */
export interface TemplateIssue {
  path: string;
  rule: string;
  message: string;
}

/** Edit allowance of an APPROVED template (spec 2.1 EDIT_QUOTA). */
export interface EditQuota {
  dayLeft: 0 | 1;
  monthLeft: number;
  nextEditAt: string | null;
}

/** The sync line of a WABA (spec 5.2 / 5.3). */
export interface SyncState {
  lastSyncedAt: string | null;
  error: { message: string; at: string } | null;
}

/** One account of `GET /accounts` (spec 5.2). Mirrors the FE `WaAccount`. */
export interface AccountDto {
  wabaId: string;
  name: string | null;
  templateCount: number | null;
  templateLimit: number | null;
  numbers: {
    channelId: number;
    displayPhoneNumber: string | null;
    label: string;
  }[];
  sync: SyncState;
}

/** The `status` filter of the list (spec 5.3). `draft` also matches `submitting`. */
export const LIST_STATUS_FILTERS = [
  'draft',
  'in_review',
  'active',
  'rejected',
  'paused',
  'disabled',
] as const;
export type ListStatusFilter = (typeof LIST_STATUS_FILTERS)[number];

export const LIST_SORTS = ['edited', 'name', 'newest'] as const;
export type ListSort = (typeof LIST_SORTS)[number];

export type ListCounts = Record<'all' | ListStatusFilter, number>;

/** `GET /` (spec 5.3). Mirrors the FE `WaListResponse`. */
export interface ListTemplatesResponse {
  wabaId: string | null;
  groups: TemplateGroupSummary[];
  counts: ListCounts;
  sync: SyncState & { stale: boolean };
}
