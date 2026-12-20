// Hand-rolled on purpose (no package applies): these are our own response
// shapes, mirrored by the frontend's contact types.

import type { ContactSource } from '../../drizzle/schema/contacts.schema';
import type { InvalidReason } from './lib/contact-rules';

export interface ContactDto {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  tags: string[];
  source: ContactSource;
  createdAt: string;
  updatedAt: string;
}

/** One WhatsApp channel's opt-in for a contact; `consentedAt` null means none. */
export interface ContactOptIn {
  channelId: number;
  consentedAt: string | null;
  source: 'dialog' | 'import' | null;
}

/** How many of the workspace's WhatsApp channels the contact has agreed on. */
export interface ContactOptInSummary {
  agreed: number;
  total: number;
}

export interface ContactListItem extends ContactDto {
  optIn: ContactOptInSummary;
}

/** The chat an existing conversation already has with the contact's number. */
export interface ContactChat {
  conversationId: string;
  lastMessageText: string | null;
  lastMessageAt: string;
}

export interface ContactDetailDto extends ContactDto {
  optIn: ContactOptIn[];
  chat: ContactChat | null;
}

export interface ContactListResponse {
  items: ContactListItem[];
  nextCursor: string | null;
  total: number | null;
  defaultCountry: string | null;
}

export interface ContactTagsResponse {
  items: Array<{ tag: string; count: number }>;
}

export interface ImportCreatedDto {
  id: string;
  remaining: number;
}

export interface ImportBatchResult {
  created: number;
  updated: number;
  unchanged: number;
  invalid: Array<{ index: number; reason: InvalidReason }>;
  optInRecorded: number;
}

export interface ImportSummaryDto {
  id: string;
  status: 'open' | 'finished';
  total: number;
  created: number;
  updated: number;
  unchanged: number;
  invalid: number;
}

/** The saved contacts holding any of the given phones or emails (the import preview). */
export interface ContactMatchResponse {
  matches: Array<{
    contactId: string;
    name: string | null;
    phone: string | null;
    email: string | null;
  }>;
}
