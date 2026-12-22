import type { InboxItem } from '../../../drizzle/schema/inbox.schema';

/**
 * Platforms where we can react to a DM (ours or theirs) through the API.
 * Mastodon has no reactions; Slack needs `reactions:write` (an app reinstall)
 * and Bluesky chat reactions are not wired, so both are left out.
 */
export const DM_REACTION_PLATFORMS: ReadonlySet<string> = new Set([
  'whatsapp',
  'telegram',
  'discord',
  'facebook',
  'instagram',
]);

/**
 * Platforms whose API edits a message we sent. WhatsApp, Messenger,
 * Instagram and Bluesky have no edit call.
 */
export const DM_EDIT_PLATFORMS: ReadonlySet<string> = new Set([
  'telegram',
  'discord',
  'mastodon',
  'slack',
]);

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function metaOf(item: Pick<InboxItem, 'metadata'>): Obj {
  return isObj(item.metadata) ? item.metadata : {};
}

const present = (v: unknown): boolean => v !== null && v !== undefined;

/** `metadata.deletedAt` is set: the message was deleted (by us or on the platform). */
export function isDeletedDm(item: Pick<InboxItem, 'metadata'>): boolean {
  return typeof metaOf(item).deletedAt === 'string';
}

/** The row names the platform message (a send that never got an id has none). */
export function hasPlatformId(
  item: Pick<InboxItem, 'platformItemId'>,
): boolean {
  return (
    typeof item.platformItemId === 'string' && item.platformItemId.trim() !== ''
  );
}

/**
 * Text and nothing else: no attachments, no contact card or location, no
 * template, no media still to arrive. Raw keys are checked, so a malformed
 * attachment still counts as one.
 */
export function isTextOnlyDm(
  item: Pick<InboxItem, 'metadata' | 'text'>,
): boolean {
  if (!item.text || item.text.trim() === '') return false;
  const meta = metaOf(item);
  const files = meta.attachments;
  if (Array.isArray(files) ? files.length > 0 : present(files)) return false;
  return (
    !present(meta.contact) &&
    !present(meta.location) &&
    !present(meta.template) &&
    !present(meta.mediaPlaceholder)
  );
}

/**
 * Our own text message on a platform that edits, not deleted, with a platform
 * id. Says nothing about the viewer: the caller adds the role check.
 */
export function canEditDm(
  item: Pick<
    InboxItem,
    'fromMe' | 'platform' | 'platformItemId' | 'metadata' | 'text'
  >,
): boolean {
  return (
    item.fromMe === true &&
    DM_EDIT_PLATFORMS.has(item.platform) &&
    hasPlatformId(item) &&
    !isDeletedDm(item) &&
    isTextOnlyDm(item)
  );
}

/** Our reaction (`metadata.reactions.me`), or undefined when we have none. */
export function myReactionOf(
  item: Pick<InboxItem, 'metadata'>,
): string | undefined {
  const reactions = metaOf(item).reactions;
  if (!isObj(reactions)) return undefined;
  const mine = reactions.me;
  return typeof mine === 'string' && mine !== '' ? mine : undefined;
}
