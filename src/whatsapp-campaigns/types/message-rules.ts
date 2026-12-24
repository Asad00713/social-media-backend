// How each blank of a campaign's template is filled, stored in
// `whatsapp_campaign_messages.rules`. Type-only module.
// Mirrors the frontend's WhatsApp campaign types; change both together.

import type { TemplateSendValues } from '../../whatsapp-templates/types/send-contract';

export type ContactField = 'first_name' | 'full_name' | 'email' | 'phone';

export type ValueRule =
  /** The same words for everyone. */
  | { from: 'same'; text: string }
  /** Taken from each person; `fallback` when they have none. */
  | { from: 'contact'; field: ContactField; fallback: string }
  /** A day (yyyy-MM-dd) the offer ends on, written in the template's language. */
  | { from: 'date'; date: string };

export interface BlankRule {
  component: 'HEADER' | 'BODY' | 'BUTTON';
  key: string;
  buttonIndex?: number;
  rule: ValueRule;
}

export interface MessageRules {
  blanks: BlankRule[];
  /** The picture, video, file or place; the same for everyone. */
  header?: Exclude<TemplateSendValues['header'], { text: string } | undefined>;
  copyCode?: string;
  /** ISO instant; templates with a countdown only. */
  ltoExpiresAt?: string;
}
