import { BadRequestException } from '@nestjs/common';
import {
  PLATFORM_CONFIG,
  type SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import type {
  ContactCard,
  SharedLocation,
} from '../conversations/dto/contract';

// The wire shapes live with the timeline contract (one definition for what
// is sent, stored and shown); re-exported for the send path.
export type { ContactCard, SharedLocation };

/** One card a DM send carries instead of text and files. */
export type DmCard = { contact: ContactCard } | { location: SharedLocation };

/** A card goes on its own: the typed text would otherwise be dropped. */
export const CARD_WITHOUT_TEXT =
  'A contact card or a location is sent on its own, without text.';
export const CARD_WITHOUT_FILES =
  "A contact card or a location can't be sent with files.";
export const ONE_CARD = 'Send a contact card or a location, not both.';

/** The row's text, which is also the conversation's snippet. */
export function dmCardText(card: DmCard): string {
  if ('contact' in card) return card.contact.name;
  return card.location.name || card.location.address || 'Location';
}

/** What the row stores under `metadata`. */
export function dmCardMetadata(
  card: DmCard,
): { contact: ContactCard } | { location: SharedLocation } {
  if ('contact' in card) {
    const { name, phones, emails } = card.contact;
    return { contact: { name, phones: [...phones], emails: [...emails] } };
  }
  const { latitude, longitude, name, address } = card.location;
  return { location: { latitude, longitude, name, address } };
}

/** 400 "{Platform} can't receive a contact card." / "... a location." */
export function cardNotSupported(
  platform: SupportedPlatform,
  card: DmCard,
): BadRequestException {
  const label = PLATFORM_CONFIG[platform]?.name ?? platform;
  return new BadRequestException(
    'contact' in card
      ? `${label} can't receive a contact card.`
      : `${label} can't receive a location.`,
  );
}

/** First name and the rest, split on the first space. */
export function splitContactName(name: string): {
  first: string;
  last: string | null;
} {
  const trimmed = name.trim();
  const at = trimmed.indexOf(' ');
  if (at === -1) return { first: trimmed, last: null };
  const last = trimmed.slice(at + 1).trim();
  return { first: trimmed.slice(0, at), last: last || null };
}
