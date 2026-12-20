/**
 * Response shapes of the WhatsApp "New message" endpoints. Mirrored by the
 * frontend: change both together.
 */
import type { MessagingLimit, QualityLevel } from './messaging-health';

export interface MessagingHealthDto {
  quality: { rating: string | null; level: QualityLevel };
  /** Null when Meta gave no limit (see `limitAvailable`). */
  limit: MessagingLimit | null;
  /** False when Meta rejected the limit field, so "no data" is not shown as "no limit". */
  limitAvailable: boolean;
  /** ISO timestamp of the Meta read. */
  fetchedAt: string;
}

export interface ResolveNewMessageResponse {
  phone: string;
  threadKey: string;
  conversationId: string | null;
  name: string | null;
  consent: { at: string; byUserId: string | null } | null;
  needsConsent: boolean;
}

export interface WaContactItem {
  key: string;
  name: string | null;
  phone: string | null;
  /** For `contacts`, `key` is the saved contact's id. */
  source: 'inbox' | 'business_app' | 'contacts';
  conversationId: string | null;
}

export interface WaContactsResponse {
  items: WaContactItem[];
}
