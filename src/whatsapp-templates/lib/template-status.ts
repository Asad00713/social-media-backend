// Status helpers of the WhatsApp templates feature (spec §3.2).
// The UI status is derived, never stored. toUiStatus must behave exactly like the
// frontend's (src/features/whatsapp-templates/lib/labels.ts): change both together.

import {
  WHATSAPP_TEMPLATE_LOCAL_STATUS,
  type WhatsAppTemplateRowStatus,
} from '../../drizzle/schema/whatsapp-templates.schema';
import type { Quality, UiStatus } from '../types/template-api.types';
import type {
  TemplateCategory,
  TemplateType,
} from '../types/template-spec.types';

/** Statuses that exist only in Schedura (one list, owned by the schema). */
export const LOCAL_STATUSES = WHATSAPP_TEMPLATE_LOCAL_STATUS;

/** Rows in these statuses are never listed. */
export const HIDDEN_STATUSES = ['DELETED', 'PENDING_DELETION'] as const;

// Typed over every status the column can hold, so a status added to the schema
// without a UI mapping fails to compile instead of falling through to 'archived'.
const UI_STATUS_OF: Record<WhatsAppTemplateRowStatus, UiStatus | 'hidden'> = {
  DRAFT: 'draft',
  SUBMITTING: 'submitting',
  PENDING: 'in_review',
  IN_APPEAL: 'in_review',
  APPROVED: 'active',
  REINSTATED: 'active',
  UNARCHIVED: 'active',
  REJECTED: 'rejected',
  PAUSED: 'paused',
  FLAGGED: 'paused',
  LIMIT_EXCEEDED: 'paused',
  DISABLED: 'disabled',
  LOCKED: 'disabled',
  ARCHIVED: 'archived',
  DELETED: 'hidden',
  PENDING_DELETION: 'hidden',
};

/**
 * Meta's (or our local) status to the UI status. `'hidden'` rows are not listed.
 * Ruling: an unknown status is neutral and still listed, so it reads as
 * `archived` (shown under All only, never sendable, never a chip).
 */
export function toUiStatus(status: string): UiStatus | 'hidden' {
  const key = status.toUpperCase();
  return Object.hasOwn(UI_STATUS_OF, key)
    ? UI_STATUS_OF[key as WhatsAppTemplateRowStatus]
    : 'archived';
}

/** Meta's quality value to the UI's. `null` while the template is not live. */
export function toQuality(score: string | null, ui: UiStatus): Quality | null {
  if (ui === 'draft' || ui === 'submitting' || ui === 'in_review') return null;
  switch (score) {
    case 'GREEN':
      return 'high';
    case 'YELLOW':
      return 'medium';
    case 'RED':
      return 'low';
    default:
      return 'pending';
  }
}

/** Only APPROVED can be sent (REINSTATED and UNARCHIVED show as active but are not sendable). */
export function isSendableStatus(status: string): boolean {
  return status === 'APPROVED';
}

/** What a Meta `rejected_reason` reads as. INVALID_FORMAT is E1a's copy; the rest is NEW. */
export const REJECTION_REASON_LABEL: Record<string, string> = {
  INVALID_FORMAT: 'Formatting or variables are invalid',
  ABUSIVE_CONTENT: 'Content breaks WhatsApp’s policies',
  INCORRECT_CATEGORY: 'The category doesn’t fit the content',
  PROMOTIONAL: 'Promotional content in a non-marketing template',
  SCAM: 'Flagged as a possible scam',
  TAG_CONTENT_MISMATCH: 'The content doesn’t match the category',
  CATEGORY_NOT_AVAILABLE: 'This category isn’t available',
};

/** `null` when there is no reason (Meta sends 'NONE' for a template that was not rejected). */
export function rejectionLabel(reason: string | null): string | null {
  if (!reason || reason === 'NONE') return null;
  return Object.hasOwn(REJECTION_REASON_LABEL, reason)
    ? REJECTION_REASON_LABEL[reason]
    : 'Meta rejected it';
}

/** The buildable (category, type) pairs (spec §4). OTHER is read-only and appears nowhere. */
export const ALLOWED_TYPES: Record<TemplateCategory, readonly TemplateType[]> =
  {
    MARKETING: ['DEFAULT', 'CATALOG', 'FLOW', 'CALL_PERMISSION', 'CAROUSEL'],
    UTILITY: ['DEFAULT', 'FLOW', 'CALL_PERMISSION'],
    AUTHENTICATION: ['OTP'],
  };
