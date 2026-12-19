import type {
  Attachment,
  ConversationRow,
  Platform,
  UserRef,
} from '../dto/contract';
import type { ConversationKind } from './thread-key';
import { normalizeStatus } from './lifecycle';
import { replyWindowState } from './reply-window';

/** The conversation columns (camelCase) plus the joined display fields. */
export interface ConversationRecord {
  id: string;
  kind: ConversationKind;
  threadKey: string;
  channelId: number;
  platform: string;
  /** Raw: an old process may still write 'to_reply' / 'done' (0111). */
  status: string;
  title: string | null;
  participantName: string | null;
  participantHandle: string | null;
  participantAvatarUrl: string | null;
  thumbnailUrl: string | null;
  lastAuthorLabel: string | null;
  lastSnippet: string | null;
  lastFromMe: boolean;
  /** Raw column (0115); anything outside the five kinds reads as none. */
  lastAttachmentKind: string | null;
  isGroup: boolean;
  unreadCount: number;
  lastMessageAt: Date;
  assignedAt: Date | null;
  laterUntil: Date | null;
  laterUntilReply: boolean;
  replyWindowClosesAt: Date | null;
  channelUsername: string | null;
  channelAccountName: string;
  assignee: UserRef | null;
  assignedBy: UserRef | null;
  scheduled: {
    id: string;
    sendAt: Date;
    by: UserRef | null;
    status: 'pending' | 'failed';
  } | null;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

const ATTACHMENT_KINDS: ReadonlySet<string> = new Set([
  'image',
  'video',
  'audio',
  'voice',
  'file',
]);

function attachmentKindOf(raw: string | null): Attachment['kind'] | null {
  return raw !== null && ATTACHMENT_KINDS.has(raw)
    ? (raw as Attachment['kind'])
    : null;
}

export function presentRow(r: ConversationRecord, now: Date): ConversationRow {
  const isThread = r.kind === 'comment_thread';
  return {
    id: r.id,
    kind: r.kind,
    threadKey: r.threadKey,
    channelId: r.channelId,
    channelLabel: r.channelUsername
      ? r.channelUsername.replace(/^@/, '')
      : r.channelAccountName,
    platform: r.platform as Platform,
    status: normalizeStatus(r.status),
    title: r.title ?? r.participantName ?? r.participantHandle ?? '',
    avatarUrl: isThread ? null : r.participantAvatarUrl,
    thumbnailUrl: isThread ? r.thumbnailUrl : null,
    snippet: {
      authorLabel: r.lastAuthorLabel,
      text: r.lastSnippet ?? '',
      fromMe: r.lastFromMe,
      attachment: attachmentKindOf(r.lastAttachmentKind),
    },
    isGroup: r.isGroup,
    unreadCount: r.unreadCount,
    lastMessageAt: r.lastMessageAt.toISOString(),
    assignee: r.assignee,
    assignedBy: r.assignedBy,
    assignedAt: iso(r.assignedAt),
    laterUntil: iso(r.laterUntil),
    laterUntilReply: r.laterUntilReply,
    doneBy: null,
    doneAt: null,
    doneVia: null,
    replyWindow: {
      closesAt: iso(r.replyWindowClosesAt),
      // WhatsApp lets a business free-text only after the customer writes. With
      // no live inbound (e.g. an imported-only thread) the window is closed so
      // the UI offers the template card, not a composer the server rejects.
      state:
        r.platform === 'whatsapp' &&
        r.kind === 'dm' &&
        r.replyWindowClosesAt === null
          ? 'closed'
          : replyWindowState(r.replyWindowClosesAt, now),
    },
    scheduled: r.scheduled
      ? {
          id: r.scheduled.id,
          sendAt: r.scheduled.sendAt.toISOString(),
          by: r.scheduled.by,
          status: r.scheduled.status,
        }
      : null,
    contentRedacted: r.platform === 'youtube' && r.lastSnippet === null,
  };
}
