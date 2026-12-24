import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql,
} from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import {
  chatMessages,
  conversations,
} from '../../drizzle/schema/chatbot.schema';
import { posts } from '../../drizzle/schema/posts.schema';
import type {
  PlatformContent,
  PostTarget,
} from '../../drizzle/schema/posts.schema';
import { inboxItems } from '../../drizzle/schema/inbox.schema';
import { inboxSavedReplies } from '../../drizzle/schema/inbox-saved-replies.schema';
import { users } from '../../drizzle/schema/users.schema';
import { livePosts } from '../../posts/soft-delete/soft-delete';
import { loadReplyContext } from '../../inbox/conversations/lib/reply-context';
import { BrandVoiceService } from '../../brand-voice/brand-voice.service';
import { mergePreferences } from '../../users/preferences/user-preferences';
import type { AutocompleteContext } from './lib/completion-prompt';
import {
  INBOX_AUTOCOMPLETE_PLATFORMS,
  inboxPlatformAllowed,
  platformName,
} from './lib/autocomplete-platforms';

/** How much of the user's own history each surface reads. */
export const MAESTRO_HISTORY_LIMIT = 20;
export const CAPTION_HISTORY_LIMIT = 15;
/** Rows read to pick the captions from (same-platform ones first). */
export const CAPTION_SCAN_LIMIT = 40;
export const CONVERSATION_LIMIT = 8;
export const OWN_REPLIES_LIMIT = 10;
export const SAVED_REPLY_TITLES_LIMIT = 20;

/** The user's own Maestro messages in this workspace, newest first. */
export function maestroHistoryQuery(
  db: DbType,
  userId: string,
  workspaceId: string,
) {
  return db
    .select({ content: chatMessages.content })
    .from(chatMessages)
    .innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .where(
      and(
        eq(conversations.userId, userId),
        eq(conversations.workspaceId, workspaceId),
        eq(chatMessages.role, 'user'),
        isNotNull(chatMessages.content),
      ),
    )
    .orderBy(desc(chatMessages.createdAt))
    .limit(MAESTRO_HISTORY_LIMIT);
}

/** Posts this user created in this workspace, live only, newest first. */
export function ownCaptionsQuery(
  db: DbType,
  userId: string,
  workspaceId: string,
) {
  return db
    .select({
      content: posts.content,
      platformContent: posts.platformContent,
      targets: posts.targets,
    })
    .from(posts)
    .where(
      and(
        eq(posts.workspaceId, workspaceId),
        eq(posts.createdById, userId),
        livePosts(),
      ),
    )
    .orderBy(desc(posts.updatedAt))
    .limit(CAPTION_SCAN_LIMIT);
}

/**
 * Replies this user wrote in this workspace's inbox, newest first. Only on
 * networks whose text may reach the model (never Threads).
 */
export function ownRepliesQuery(
  db: DbType,
  userId: string,
  workspaceId: string,
) {
  return db
    .select({ text: inboxItems.text })
    .from(inboxItems)
    .where(
      and(
        eq(inboxItems.workspaceId, workspaceId),
        eq(inboxItems.authoredByUserId, userId),
        eq(inboxItems.fromMe, true),
        inArray(inboxItems.platform, [...INBOX_AUTOCOMPLETE_PLATFORMS]),
        isNotNull(inboxItems.text),
        sql`btrim(${inboxItems.text}) <> ''`,
      ),
    )
    .orderBy(desc(inboxItems.platformCreatedAt))
    .limit(OWN_REPLIES_LIMIT);
}

/** The workspace's saved replies, most used first; names only. */
export function savedReplyTitlesQuery(db: DbType, workspaceId: string) {
  return db
    .select({ name: inboxSavedReplies.name })
    .from(inboxSavedReplies)
    .where(
      and(
        eq(inboxSavedReplies.workspaceId, workspaceId),
        isNull(inboxSavedReplies.deletedAt),
      ),
    )
    .orderBy(desc(inboxSavedReplies.usageCount), asc(inboxSavedReplies.name))
    .limit(SAVED_REPLY_TITLES_LIMIT);
}

export function preferencesQuery(db: DbType, userId: string) {
  return db
    .select({ preferences: users.preferences })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
}

interface CaptionRow {
  content: string | null;
  platformContent: Partial<Record<string, PlatformContent>> | null;
  targets: PostTarget[] | null;
}

/**
 * Up to {@link CAPTION_HISTORY_LIMIT} distinct captions, those written for
 * `platform` first (its own override when the post has one), the rest after.
 */
export function pickCaptions(rows: CaptionRow[], platform?: string): string[] {
  const same: string[] = [];
  const other: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const override = platform
      ? row.platformContent?.[platform]?.text
      : undefined;
    const text = (override?.trim() ? override : (row.content ?? '')).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const forPlatform =
      !!platform &&
      (!!override?.trim() ||
        (row.targets ?? []).some((t) => t.platform === platform));
    (forPlatform ? same : other).push(text);
  }
  return [...same, ...other].slice(0, CAPTION_HISTORY_LIMIT);
}

export interface ContextRequest {
  surface: AutocompleteContext['surface'];
  userId: string;
  workspaceId: string;
  platform?: string;
  conversationId?: string;
}

/**
 * Loads what one suggestion is written from, scoped to the caller: their own
 * writing, in this workspace, and for the inbox only the conversation asked
 * about (workspace-scoped). Returns null when the request must not reach the
 * model at all: an inbox conversation on Threads or on a network not on the
 * allow list, or one this workspace does not have.
 */
@Injectable()
export class AutocompleteContextService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly brandVoice: BrandVoiceService,
  ) {}

  /** The user's `writingSuggestions` preference; a missing user is off. */
  async suggestionsOn(userId: string): Promise<boolean> {
    const [row] = await preferencesQuery(this.db, userId);
    if (!row) return false;
    return mergePreferences(row.preferences).writingSuggestions;
  }

  async load(req: ContextRequest): Promise<AutocompleteContext | null> {
    switch (req.surface) {
      case 'maestro':
        return this.maestro(req);
      case 'composer':
        return this.composer(req);
      case 'inbox':
        return this.inbox(req);
    }
  }

  private async maestro(req: ContextRequest): Promise<AutocompleteContext> {
    const rows = await maestroHistoryQuery(
      this.db,
      req.userId,
      req.workspaceId,
    );
    return {
      surface: 'maestro',
      pastWriting: rows.map((r) => (r.content ?? '').trim()).filter(Boolean),
    };
  }

  private async composer(req: ContextRequest): Promise<AutocompleteContext> {
    const name = platformName(req.platform);
    // An unknown platform value is not used to pick or describe anything.
    const platform = name ? req.platform : undefined;
    const [rows, voice] = await Promise.all([
      ownCaptionsQuery(this.db, req.userId, req.workspaceId),
      // Never throws: a voice read failing leaves the voice out.
      this.brandVoice.promptFor(req.workspaceId, {
        platform,
        omitHashtags: true,
      }),
    ]);
    return {
      surface: 'composer',
      platformName: name,
      brandVoice: voice,
      pastWriting: pickCaptions(rows as CaptionRow[], platform),
    };
  }

  private async inbox(
    req: ContextRequest,
  ): Promise<AutocompleteContext | null> {
    if (!req.conversationId) return null;
    let thread: Awaited<ReturnType<typeof loadReplyContext>>;
    try {
      thread = await loadReplyContext(
        this.db,
        req.workspaceId,
        req.conversationId,
      );
    } catch (err) {
      // Not this workspace's conversation: no suggestion, and no hint why.
      if (err instanceof NotFoundException) return null;
      throw err;
    }
    // Threads (or a network not allowed) never reaches the model.
    if (!inboxPlatformAllowed(thread.platform)) return null;

    const [own, saved] = await Promise.all([
      ownRepliesQuery(this.db, req.userId, req.workspaceId),
      savedReplyTitlesQuery(this.db, req.workspaceId),
    ]);
    return {
      surface: 'inbox',
      platformName: platformName(thread.platform),
      conversation: thread.messages.slice(-CONVERSATION_LIMIT),
      pastWriting: own.map((r) => (r.text ?? '').trim()).filter(Boolean),
      savedReplyTitles: saved.map((s) => s.name),
    };
  }
}
