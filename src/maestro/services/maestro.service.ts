import {
  Injectable,
  Logger,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import type { MaestroTone } from '../../drizzle/schema/users.schema';
import { UsersService } from '../../users/users.service';
import { WorkspaceService } from '../../workspace/workspace.service';
import { ConversationService } from '../../chatbot/services/conversation.service';
import { TokenTrackingService } from '../../chatbot/services/token-tracking.service';
import { GroqService } from '../../ai/groq.service';
import { PexelsService } from '../../pexels/pexels.service';
import { UnsplashService } from '../../channels/services/unsplash.service';
import { TavilyService } from '../../ai/services/tavily.service';
import { DiscordService } from '../../channels/services/discord.service';
import { SlackService } from '../../channels/services/slack.service';
import { InboxService } from '../../inbox/inbox.service';
import { ScheduledMessagesService } from '../../inbox/services/scheduled-messages.service';
import { ConversationDetailService } from '../../inbox/conversations/services/conversation-detail.service';
import { ConversationListService } from '../../inbox/conversations/services/conversation-list.service';
import { ConversationPresenter } from '../../inbox/conversations/services/conversation-presenter.service';
import { DripService } from '../../drips/drip.service';
import { WorkspaceRoleService } from '../../workspace-members/workspace-role.service';
import { PostService } from '../../posts/services/post.service';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import {
  AgentRuntimeSelector,
  type AgentRuntimeKind,
} from '../runtime/runtime-selector';
import { MaestroKeyService } from './maestro-key.service';
import { assembleMaestroTools } from '../tools/assemble';
import { gateTools } from '../tools/capability-gate';
import {
  NO_LONGER_MEMBER_MESSAGE,
  WorkspaceAccessService,
} from '../../workspace-members/workspace-access.service';
import {
  isConfirmCard,
  isPendingAction,
  type PendingAction,
} from '../tools/confirm';
import { runTool } from '../tools/run-tool';
import {
  COMMIT_META_KEY,
  POST_PREVIEW_KIND,
  PREVIEW_META_KEY,
  PREVIEW_SOURCE_META_KEY,
  isPostPreview,
  isPostPreviewCommit,
  proposalArgs,
  storedPreview,
  type PostCardAction,
  type PostPreview,
  type PostPreviewCommit,
} from '../tools/post-preview';
import {
  POST_COMPOSE_TOOLS,
  failureOf,
  postIdOf,
  refsOf,
  replyFor,
} from './post-card-replies';
import {
  mergeReferences,
  isReferencePayload,
  referenceMarker,
  type EntityReference,
} from '../tools/references';
import { ChannelService } from '../../channels/services/channel.service';
import { CampaignsService } from '../../campaigns/campaigns.service';
import { MediaItemService } from '../../media-library/services/media-item.service';
import { TemplateService } from '../../media-library/services/template.service';
import { TextSnippetService } from '../../media-library/services/text-snippet.service';
import { SavedLinkService } from '../../media-library/services/saved-link.service';
import { CategoryService } from '../../media-library/services/category.service';
import {
  resolveAgentAuth,
  MaestroAuthUnavailableError,
} from '../auth/agent-auth';
import {
  STATIC_SYSTEM_PROMPT,
  CONFIRM_BEFORE_SEND_POLICY,
  tonePolicy,
  todayPolicy,
  pagePolicy,
  bridgeChannelPolicy,
} from '../prompt/system-prompt';
import { z } from 'zod';
import type {
  AgentRunInput,
  AgentToolDefinition,
  ConversationTurn,
  MaestroAttachment,
  ToolContext,
} from '../maestro.types';
import {
  MAESTRO_IMAGE_MIME,
  MAESTRO_IMAGE_MAX_BYTES,
  MAESTRO_PDF_MIME,
  MAESTRO_PDF_MAX_BYTES,
  type MaestroAttachmentKind,
} from '../dto/send-message.dto';

/** What a member whose role can't draft is told when they use Maestro. */
export const MAESTRO_ROLE_REFUSAL =
  "Your role can't use Maestro in this workspace.";

const DEFAULT_MODEL = process.env.MAESTRO_MODEL || 'claude-haiku-4-5';
const ALLOWED_MODELS = new Set(['claude-haiku-4-5', 'claude-sonnet-4-6']);
const HISTORY_LIMIT = 20;
/**
 * The agent meters REAL Anthropic tokens (a turn easily costs 1,000+). We bill
 * the workspace at 1 user token per 100 real agent tokens, so a 1,000-token turn
 * deducts 10. Plan/add-on allowances (and the meter) are denominated in these
 * user tokens — stored 1:1 in workspaceUsage and shown as-is. The 100:1 ratio is
 * applied at RECORD time (real → user tokens), NOT at display.
 */
const AGENT_TOKENS_PER_USER_TOKEN = 100;

/** No model ran, so there is nothing to report. */
const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

/** Outward tools report failure as `{ ok: false, message }`. */
function isFailedToolResult(result: unknown): boolean {
  return Boolean(
    result &&
    typeof result === 'object' &&
    (result as { ok?: unknown }).ok === false,
  );
}

function failureMessage(result: unknown): string {
  const message = (result as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : 'the send failed.';
}
/** Sentinel the model emits before its follow-up suggestions (stripped from UI text). */
const FOLLOWUPS_MARKER = '__FOLLOWUPS__';

/**
 * Words that judge a posting schedule the app knows nothing about.
 *
 * "Fill the gaps" tells the user their calendar is short of something. Nobody
 * set a target, so there is nothing for it to be short of — three posts a week
 * may be exactly the plan. The prompt asked the model not to say this and the
 * model said it anyway, twice, which is what a prompt can do: ask.
 */
const CADENCE_JUDGEMENT = /\b(gaps?|rhythm|cadence|consistency)\b/gi;

/** The same suggestion, with the judgement taken out. */
export function withoutCadenceJudgement(suggestion: string): string {
  if (!CADENCE_JUDGEMENT.test(suggestion)) return suggestion;
  CADENCE_JUDGEMENT.lastIndex = 0;
  return (
    suggestion
      // "Add more posts to fill the gaps" — the tail is the judgement, and the
      // sentence already says what to do without it.
      .replace(
        /\s*\bto\s+(fill|close|fix)\s+(the\s+|my\s+|those\s+)?gaps?\b/gi,
        '',
      )
      .replace(
        /\b(fill|close|fix)\s+(the\s+|my\s+|those\s+)?gaps?\b/gi,
        'add posts',
      )
      .replace(/\bgaps?\b/gi, 'empty days')
      .replace(/\b(posting\s+)?(rhythm|cadence|consistency)\b/gi, 'schedule')
      .replace(/\s{2,}/g, ' ')
      .trim()
  );
}

/** SSE events the controller writes to the client. */
export type MaestroSseEvent =
  | { event: 'thinking'; data: { text: string } }
  | { event: 'tool_executing'; data: { tool: string; input: unknown } }
  | {
      event: 'tool_result';
      data: { tool: string; output: unknown; isError: boolean };
    }
  | { event: 'message_stream'; data: { token: string } }
  /**
   * The turn's assistant row has been opened; this is its id.
   *
   * Emitted before any text, so a client knows what to call the reply it is
   * about to receive even if the turn is stopped mid-stream — `message_complete`
   * carries the same id, and never arrives on an abort.
   */
  | { event: 'message_start'; data: { messageId: string } }
  | { event: 'message_complete'; data: { content: string; messageId: string } }
  | { event: 'followups'; data: { suggestions: string[] } }
  | { event: 'title'; data: { title: string } }
  | {
      event: 'done';
      data: {
        usage: { inputTokens: number; outputTokens: number; costUsd: number };
        budget: MaestroBudget;
      };
    }
  | { event: 'error'; data: { message: string } };

/** AI budget snapshot (in credits) surfaced to the UI meter. */
export interface MaestroBudget {
  /** Credits consumed this period (1 credit = 100 raw tokens). */
  used: number;
  /** Credit allowance for the period. */
  limit: number;
  /** Credits remaining (never negative). */
  remaining: number;
  /** True once the raw-token budget is exhausted. */
  exceeded: boolean;
  /** ISO string; null when no monthly reset is configured. */
  resetDate: string | null;
  /**
   * Which allowance `exceeded` is about (audit #9). `daily` means the month
   * still has credits and Maestro is back at `dailyResetDate` — the panel
   * must not say "your tokens reset on <next month>". The month wins a tie.
   */
  limitedBy: 'monthly' | 'daily' | null;
  /** ISO string: the next 00:00 UTC, when the daily allowance starts over. */
  dailyResetDate: string;
}

/** One question (confirm card or ask_user) surfaced from a headless turn. */
export interface HeadlessQuestionItem {
  header: string;
  question: string;
  options: string[];
  multiSelect: boolean;
}

export interface HeadlessQuestionSet {
  questions: HeadlessQuestionItem[];
}

export interface HeadlessMediaItem {
  url: string;
  title?: string;
}

/** Result of a headless turn — text plus any question/media the agent emitted. */
export interface HeadlessTurnResult {
  text: string;
  question?: HeadlessQuestionSet;
  media?: HeadlessMediaItem[];
}

/**
 * Orchestrates one Maestro chat turn: authorize → persist user message → replay
 * history → run the agent runtime → translate `AgentEvent`s to SSE → persist the
 * assistant message. Persistence reuses the existing chatbot conversation
 * tables (stateless DB-replay).
 */
@Injectable()
export class MaestroService {
  private readonly logger = new Logger(MaestroService.name);

  constructor(
    private readonly runtimes: AgentRuntimeSelector,
    private readonly conversations: ConversationService,
    private readonly usersService: UsersService,
    private readonly workspaceService: WorkspaceService,
    private readonly tokens: TokenTrackingService,
    private readonly groq: GroqService,
    private readonly pexels: PexelsService,
    private readonly unsplash: UnsplashService,
    private readonly tavily: TavilyService,
    private readonly discord: DiscordService,
    private readonly slack: SlackService,
    private readonly posts: PostService,
    private readonly inbox: InboxService,
    private readonly conversationPresenter: ConversationPresenter,
    private readonly conversationList: ConversationListService,
    private readonly conversationDetail: ConversationDetailService,
    private readonly r2: CloudflareR2Service,
    private readonly keys: MaestroKeyService,
    private readonly channels: ChannelService,
    private readonly campaigns: CampaignsService,
    private readonly libraryItems: MediaItemService,
    private readonly libraryTemplates: TemplateService,
    private readonly librarySnippets: TextSnippetService,
    private readonly libraryLinks: SavedLinkService,
    private readonly libraryCategories: CategoryService,
    private readonly scheduledMessages: ScheduledMessagesService,
    private readonly drips: DripService,
    private readonly roles: WorkspaceRoleService,
    private readonly access: WorkspaceAccessService,
  ) {}

  /**
   * Issue a presigned R2 upload URL for a chat attachment, enforcing Maestro's
   * stricter type/size caps (well under Claude's hard limits) before delegating
   * to the shared R2 service. Images go under the R2 'image' kind, PDFs under
   * 'file'.
   */
  async presignAttachment(
    userId: string,
    dto: {
      workspaceId: string;
      kind: MaestroAttachmentKind;
      contentType: string;
      sizeBytes: number;
      filename?: string;
    },
  ) {
    const { workspaceId, kind, contentType, sizeBytes, filename } = dto;
    if (kind === 'image') {
      if (!MAESTRO_IMAGE_MIME.includes(contentType as never)) {
        throw new BadRequestException(
          'Unsupported image type. Use JPEG, PNG, GIF, or WebP.',
        );
      }
      if (sizeBytes > MAESTRO_IMAGE_MAX_BYTES) {
        throw new BadRequestException('Image is too large (max 4 MB).');
      }
      return this.r2.createPresignedUpload({
        workspaceId,
        userId,
        kind: 'image',
        contentType,
        sizeBytes,
        filename,
      });
    }
    // pdf
    if (contentType !== MAESTRO_PDF_MIME) {
      throw new BadRequestException('Only PDF files are supported.');
    }
    if (sizeBytes > MAESTRO_PDF_MAX_BYTES) {
      throw new BadRequestException('PDF is too large (max 15 MB).');
    }
    return this.r2.createPresignedUpload({
      workspaceId,
      userId,
      kind: 'file',
      contentType,
      sizeBytes,
      filename,
    });
  }

  /** Never throws: falls back to the pre-existing voice. */
  private async resolveTone(userId: string): Promise<MaestroTone> {
    try {
      return await this.usersService.getMaestroTone(userId);
    } catch (err) {
      this.logger.warn(`Tone lookup failed, using professional: ${err}`);
      return 'professional';
    }
  }

  /** The caller's Maestro reply style (see tonePolicy). */
  getTone(userId: string): Promise<MaestroTone> {
    return this.usersService.getMaestroTone(userId);
  }

  /** Set the caller's Maestro reply style. */
  setTone(userId: string, tone: MaestroTone): Promise<void> {
    return this.usersService.setMaestroTone(userId, tone);
  }

  /**
   * The key is a billing credential, so only whoever holds `billing:manage`
   * (the workspace owner) may see or change it. A caller without it gets
   * assertCan's own 404. The workspace is then loaded by id (live only), not
   * by `ownerId`.
   */
  private async assertKeyAccess(userId: string, workspaceId: string) {
    await this.access.assertCan(workspaceId, userId, 'billing:manage');
    await this.workspaceService.findDetail(workspaceId);
  }

  /**
   * Maestro key + first-run state for a workspace. Owner-only (see
   * `assertKeyAccess`). Returns only a MASKED hint — the key itself never
   * leaves the server.
   */
  async getKeyStatus(userId: string, workspaceId: string) {
    await this.assertKeyAccess(userId, workspaceId);
    return this.keys.getStatus(workspaceId);
  }

  /** Validate against Anthropic, then store the workspace's own key. */
  async setOwnKey(userId: string, workspaceId: string, apiKey: string) {
    await this.assertKeyAccess(userId, workspaceId);
    return this.keys.setKey(workspaceId, apiKey);
  }

  /** Drop the workspace's key — Maestro reverts to the platform key. */
  async removeOwnKey(userId: string, workspaceId: string) {
    await this.assertKeyAccess(userId, workspaceId);
    return this.keys.removeKey(workspaceId);
  }

  /** Mark the first-run Maestro wizard complete. */
  async completeOnboarding(userId: string, workspaceId: string) {
    await this.assertKeyAccess(userId, workspaceId);
    return this.keys.markOnboarded(workspaceId);
  }

  /** Record a 👍/👎 on an assistant message (owner-checked). */
  async setFeedback(
    messageId: string,
    userId: string,
    feedback: 'good' | 'bad' | null,
  ) {
    await this.conversations.setMessageFeedback(messageId, userId, feedback);
    return { ok: true };
  }

  /**
   * Current AI budget for a workspace, in user tokens (the unit shown on the
   * meter). Stored 1:1 — the 100:1 real→user conversion already happened when
   * usage was recorded, so no division here.
   */
  async getUsage(workspaceId: string): Promise<MaestroBudget> {
    const s = await this.tokens.getUsageSummary(workspaceId);
    return {
      used: s.used,
      limit: s.limit,
      remaining: Math.max(0, s.limit - s.used),
      exceeded: s.exceeded,
      resetDate: s.resetDate ? s.resetDate.toISOString() : null,
      limitedBy: s.reason,
      dailyResetDate: s.daily.resetsAt.toISOString(),
    };
  }

  async createConversation(
    userId: string,
    workspaceId: string,
    title?: string,
  ) {
    return this.conversations.create(userId, workspaceId, title);
  }

  /**
   * Conversations for the history list (most-recent first). Always the
   * caller's own, whatever their role: a Maestro chat can hold a teammate's
   * private questions, so owners and admins do not read each other's history.
   */
  async listConversations(userId: string, workspaceId: string) {
    return this.conversations.list(userId, workspaceId);
  }

  /**
   * Run one turn HEADLESS (no SSE) — for the external bridge (Telegram/WhatsApp).
   * Reuses `streamMessage` so history replay, budget enforcement, tool wiring and
   * persistence are identical to the in-app path; we just collect the result
   * instead of streaming it. Confirm-before-send defaults ON (unattended
   * surface). Captures any question (confirm card / ask_user) and media so the
   * channel can render buttons / image previews.
   */
  async runHeadlessTurn(params: {
    conversationId: string;
    userId: string;
    message: string;
    confirmBeforeSend?: boolean;
    sourceChannel?: 'telegram' | 'whatsapp';
    /** Fired the instant the inbound user turn is persisted (before the reply). */
    onUserMessagePersisted?: () => void;
  }): Promise<HeadlessTurnResult> {
    const controller = new AbortController();
    let streamed = '';
    let final = '';
    let question: HeadlessQuestionSet | undefined;
    let media: HeadlessMediaItem[] | undefined;
    for await (const ev of this.streamMessage(
      {
        conversationId: params.conversationId,
        userId: params.userId,
        message: params.message,
        confirmBeforeSend: params.confirmBeforeSend ?? true,
        sourceChannel: params.sourceChannel,
        onUserMessagePersisted: params.onUserMessagePersisted,
      },
      controller.signal,
    )) {
      if (ev.event === 'message_stream') {
        streamed += ev.data.token;
      } else if (ev.event === 'message_complete') {
        final = ev.data.content;
      } else if (ev.event === 'tool_result' && !ev.data.isError) {
        const data = this.parseToolPayload(ev.data.output);
        if (!data) continue;
        if (data.kind === 'question') {
          const qs = this.normalizeHeadlessQuestions(data);
          if (qs) question = qs;
        } else if (data.kind === 'media' && Array.isArray(data.items)) {
          const items = (data.items as Record<string, unknown>[])
            .map((it) => ({
              url: String(it.url ?? it.src ?? ''),
              title: it.title ? String(it.title) : undefined,
            }))
            .filter((it) => it.url);
          if (items.length) media = items;
        }
      } else if (ev.event === 'error') {
        return {
          text:
            (final || streamed).trim() ||
            "Sorry — I hit an error and couldn't finish that.",
          question,
          media,
        };
      }
    }
    return { text: (final || streamed).trim(), question, media };
  }

  /** Normalize an ask_user / confirm-card payload into a headless question set. */
  private normalizeHeadlessQuestions(
    data: Record<string, unknown>,
  ): HeadlessQuestionSet | null {
    const raw = Array.isArray(data.questions) ? data.questions : [];
    const questions = (raw as Record<string, unknown>[])
      .map((q) => {
        const question = String(q.question ?? '').trim();
        const options = Array.isArray(q.options)
          ? (q.options as unknown[]).map(String).filter(Boolean)
          : [];
        const header = String(q.header ?? '').trim() || question.slice(0, 24);
        return {
          header,
          question,
          options,
          multiSelect: Boolean(q.multiSelect),
        };
      })
      // Option-less questions survive here too, so a bridge user is asked the
      // same thing a panel user is. The bridge renders options as a reply
      // keyboard and falls back to plain text without them — which is the
      // right shape for an open question: they just answer in their next
      // message. Dropping it here instead made the turn end silently.
      .filter((q) => q.question);
    return questions.length ? { questions } : null;
  }

  /** Tool results arrive as MCP content blocks: [{ type:'text', text:'<json>' }]. */
  private parseToolPayload(output: unknown): Record<string, unknown> | null {
    if (!Array.isArray(output)) return null;
    const block = output.find(
      (b) =>
        b && typeof b === 'object' && (b as { type?: string }).type === 'text',
    ) as { text?: string } | undefined;
    if (!block?.text) return null;
    try {
      return JSON.parse(block.text) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** Past messages of a conversation the caller owns (for replaying history). */
  async getConversationMessages(conversationId: string, userId: string) {
    const conversation = await this.conversations.findById(conversationId);
    if (conversation.userId !== userId) {
      throw new ForbiddenException('Not your conversation');
    }
    return this.conversations.getMessages(conversationId);
  }

  /**
   * The tool set for one turn. Shared by the agent run and the approval path,
   * so an approved action re-invokes the SAME handler the card came from —
   * built with the same options, not a lookalike.
   */
  private buildTools(opts: {
    confirmBeforeSend: boolean;
    webSearchEnabled: boolean;
    /**
     * Whether the caller has a UI to navigate. False on the bridges, where
     * "I've opened Billing for you" would be a lie — there is no page there.
     */
    canNavigate?: boolean;
  }): AgentToolDefinition[] {
    return gateTools(
      assembleMaestroTools(
        {
          users: this.usersService,
          workspaces: this.workspaceService,
          unsplash: this.unsplash,
          pexels: this.pexels,
          tavily: this.tavily,
          discord: this.discord,
          slack: this.slack,
          inbox: this.inbox,
          conversations: {
            presenter: this.conversationPresenter,
            list: this.conversationList,
            detail: this.conversationDetail,
          },
          posts: this.posts,
          channels: this.channels,
          campaigns: this.campaigns,
          scheduledMessages: this.scheduledMessages,
          drips: this.drips,
          library: {
            items: this.libraryItems,
            templates: this.libraryTemplates,
            snippets: this.librarySnippets,
            links: this.libraryLinks,
            categories: this.libraryCategories,
          },
        },
        opts,
      ),
      // A WRITE tool is held to the same workspace role as the REST route that
      // does the same thing, so a Viewer cannot publish or message through chat.
      this.access,
    );
  }

  /**
   * Perform the action a confirm card was waiting on.
   *
   * The card records which tool asked and with what (`pendingAction`), so the
   * approval re-invokes that handler directly. The model is never asked to
   * make the connection — it used to be, from chat text alone, and Haiku
   * routinely re-asked instead.
   *
   * Everything read back from metadata is treated as untrusted: the stored
   * arguments face the tool's own Zod schema before the handler sees them, and
   * `ctx` is rebuilt from the authenticated request, never from the payload.
   * A stored blob must not be usable as a capability.
   *
   * Returns null when the approval cannot be honoured, in which case the
   * caller falls back to a normal agent turn rather than failing the request.
   */
  private async resolveApproval(params: {
    approval: { messageId: string; option: string };
    conversationId: string;
    ctx: ToolContext;
    confirmBeforeSend: boolean;
    webSearchEnabled: boolean;
  }): Promise<{ approved: boolean; result?: unknown; tool?: string } | null> {
    const { approval, conversationId, ctx } = params;

    const recent = await this.conversations.getRecentMessages(
      conversationId,
      HISTORY_LIMIT,
    );
    // Scoped to THIS conversation, so a message id from elsewhere cannot be
    // used to trigger an action here.
    const message = recent.find((m) => m.id === approval.messageId);
    if (!message || message.role !== 'assistant') return null;

    const meta = message.metadata as {
      maestroQuestion?: { pendingAction?: unknown };
      maestroResolved?: unknown;
      [key: string]: unknown;
    } | null;
    // An approval must not be replayable.
    if (meta?.maestroResolved) return null;

    const pending = meta?.maestroQuestion?.pendingAction;
    if (!isPendingAction(pending)) return null;

    if (approval.option !== pending.yesLabel) {
      // Declined: nothing runs, and the card is closed so it cannot be
      // answered a second time.
      await this.conversations.setMessageMetadata(approval.messageId, {
        ...(meta ?? {}),
        maestroResolved: { approved: false, at: new Date().toISOString() },
      });
      return { approved: false };
    }

    const tool = this.buildTools({
      confirmBeforeSend: params.confirmBeforeSend,
      webSearchEnabled: params.webSearchEnabled,
    }).find((t) => t.name === pending.tool);
    if (!tool) return null;

    // Re-validate the stored arguments against the tool's own schema. They
    // have been through the database since they were captured.
    const parsed = z
      .object(tool.inputSchema as Record<string, z.ZodTypeAny>)
      .safeParse({ ...pending.args, confirmed: true });
    if (!parsed.success) {
      this.logger.warn(
        `Approval rejected: stored args failed ${pending.tool} schema`,
      );
      return null;
    }

    // A card that would CREATE a post from a preview card claims that
    // preview first, atomically: whichever of its cards (or buttons) gets
    // there first makes the post, and every other one is refused. Without it
    // a preview with two confirm cards open could schedule twice.
    const previewId = this.previewForApproval(
      pending.tool,
      approval.messageId,
      meta,
      recent,
    );
    if (previewId === false) {
      await this.conversations.setMessageMetadata(approval.messageId, {
        ...(meta ?? {}),
        maestroResolved: { approved: false, at: new Date().toISOString() },
      });
      return {
        approved: true,
        tool: pending.tool,
        result: {
          kind: 'post',
          ok: false,
          message:
            'That preview is too far back in this chat to act on. Ask me to draft the post again.',
        },
      };
    }
    let claim: PostPreviewCommit | null = null;
    if (previewId) {
      claim = {
        action: pending.tool === 'schedule_post' ? 'schedule' : 'save',
        at: new Date().toISOString(),
      };
      const won = await this.conversations.claimMessageMetadataKey(
        previewId,
        COMMIT_META_KEY,
        claim as unknown as Record<string, unknown>,
      );
      if (!won) {
        // Closed with the claim already on it: re-read is unnecessary, the
        // spread below only touches this card's own message.
        await this.conversations.setMessageMetadataKey(
          approval.messageId,
          'maestroResolved',
          { approved: false, at: new Date().toISOString() },
        );
        return {
          approved: true,
          tool: pending.tool,
          result: {
            kind: 'post',
            ok: false,
            message:
              'That preview was already used, so nothing new was created.',
          },
        };
      }
    }

    // A handler may THROW, notably the role check in gateTools when the
    // caller's role no longer allows this action. That must come back as a
    // failed result the reply can explain, not end the stream.
    let result: unknown;
    try {
      result = await tool.handler(parsed.data, ctx);
    } catch (err) {
      result = {
        ok: false,
        message: err instanceof Error ? err.message : 'the action failed.',
      };
    }

    // The claim becomes the record of what the preview turned into — or is
    // released when nothing was written, so the user can try again.
    let commit: PostPreviewCommit | null = null;
    if (previewId && claim) {
      const postId = postIdOf(result);
      commit = postId ? { ...claim, postId } : null;
      if (previewId !== approval.messageId) {
        await this.conversations.setMessageMetadataKey(
          previewId,
          COMMIT_META_KEY,
          commit as unknown as Record<string, unknown> | null,
        );
      }
    }
    // `meta` was read before the claim; when the preview rides on this very
    // message the claim's outcome is written back here, not left to be
    // overwritten by the stale copy.
    const ownMeta = { ...(meta ?? {}) };
    if (previewId && previewId === approval.messageId) {
      if (commit) ownMeta[COMMIT_META_KEY] = commit;
      else delete ownMeta[COMMIT_META_KEY];
    }
    await this.conversations.setMessageMetadata(approval.messageId, {
      ...ownMeta,
      maestroResolved: { approved: true, at: new Date().toISOString() },
    });
    return { approved: true, result, tool: pending.tool };
  }

  /**
   * The preview message an approval would create a post from, if any.
   *
   * Only `create_post` / `schedule_post` create a post; `publish_post` acts on
   * one that exists already. The preview is either on the card's own message
   * (the model's schedule_post card rides on it) or named by
   * `maestroPostPreviewSource` (a card raised by the preview's Schedule
   * button). `false` when a named preview is no longer in reach — refused
   * rather than run unguarded.
   */
  private previewForApproval(
    tool: string,
    messageId: string,
    meta: Record<string, unknown> | null,
    recent: { id: string; metadata: unknown }[],
  ): string | null | false {
    if (tool !== 'create_post' && tool !== 'schedule_post') return null;
    const source = meta?.[PREVIEW_SOURCE_META_KEY];
    if (typeof source === 'string' && source) {
      const found = recent.find((m) => m.id === source);
      const sourceMeta = (found?.metadata ?? null) as Record<
        string,
        unknown
      > | null;
      return found && isPostPreview(sourceMeta?.[PREVIEW_META_KEY])
        ? source
        : false;
    }
    return isPostPreview(meta?.[PREVIEW_META_KEY]) ? messageId : null;
  }

  /**
   * Emit the turn for an approval that was performed without the model.
   *
   * The events mirror a normal turn (tool_executing → tool_result → text →
   * complete → done) so the frontend needs no new event type, and the reply is
   * a short confirmation written here rather than generated — there is nothing
   * left to decide, and a model round-trip would only reintroduce the chance
   * of it re-asking.
   */
  private async *completeApprovalTurn(params: {
    conversationId: string;
    outcome: { approved: boolean; result?: unknown; tool?: string };
    model: string;
    userId: string;
    ctx: ToolContext;
    isByok: boolean;
  }): AsyncGenerator<MaestroSseEvent> {
    const { conversationId, outcome, model, userId, ctx } = params;

    if (!outcome.approved) {
      const text = 'No problem — I have not sent it.';
      const saved = await this.conversations.addMessage(
        conversationId,
        'assistant',
        text,
        undefined,
        model,
        0,
      );
      yield { event: 'message_stream', data: { token: text } };
      yield {
        event: 'message_complete',
        data: { content: text, messageId: saved.id },
      };
      yield {
        event: 'done',
        data: {
          usage: EMPTY_USAGE,
          budget: await this.getUsage(ctx.workspaceId),
        },
      };
      return;
    }

    const tool = outcome.tool ?? 'action';
    yield { event: 'tool_executing', data: { tool, input: {} } };
    const output = [
      { type: 'text', text: JSON.stringify(outcome.result ?? {}) },
    ];
    const failed = isFailedToolResult(outcome.result);
    yield {
      event: 'tool_result',
      data: { tool, output, isError: failed },
    };

    // The post tools say what happened to WHICH post, citing it, and keep
    // the chip on the record; every other tool keeps the old line.
    const isPostTool = POST_COMPOSE_TOOLS.has(tool);
    const text = failed
      ? `That did not go through: ${failureMessage(outcome.result)}`
      : isPostTool
        ? replyFor(tool, outcome.result)
        : 'Done — sent.';
    const refs = isPostTool ? refsOf(outcome.result) : [];
    const saved = await this.conversations.addMessage(
      conversationId,
      'assistant',
      text,
      refs.length > 0 ? { maestroRefs: refs } : undefined,
      model,
      0,
    );
    yield { event: 'message_stream', data: { token: text } };
    yield {
      event: 'message_complete',
      data: { content: text, messageId: saved.id },
    };

    // The action ran on our infrastructure but without a model call, so there
    // are no agent tokens to convert. Logged at the floor so the turn still
    // appears in usage history.
    await this.tokens.recordUsage(
      ctx.workspaceId,
      userId,
      1,
      'maestro_chat',
      { apiInputTokens: 0, apiOutputTokens: 0, outputLength: text.length },
      { billable: !params.isByok },
    );

    yield {
      event: 'done',
      data: {
        usage: EMPTY_USAGE,
        budget: await this.getUsage(ctx.workspaceId),
      },
    };
  }

  /**
   * Perform a click on a post preview card and emit it as a turn.
   *
   * The events mirror an approval turn (tool_executing → tool_result → text →
   * complete → done), so the frontend reads the outcome the way it reads any
   * tool result, and no model runs.
   */
  private async *runPostAction(params: {
    postAction: {
      messageId: string;
      action: PostCardAction;
      scheduledAt?: string;
    };
    conversationId: string;
    ctx: ToolContext;
    confirmBeforeSend: boolean;
    webSearchEnabled: boolean;
    model: string;
    userId: string;
    isByok: boolean;
  }): AsyncGenerator<MaestroSseEvent> {
    const { conversationId, ctx, model, userId } = params;
    const outcome = await this.performPostAction(params);

    for (const step of outcome.steps) {
      yield { event: 'tool_executing', data: { tool: step.tool, input: {} } };
      yield {
        event: 'tool_result',
        data: {
          tool: step.tool,
          output: [{ type: 'text', text: JSON.stringify(step.data) }],
          isError: step.isError,
        },
      };
    }

    const saved = await this.conversations.addMessage(
      conversationId,
      'assistant',
      outcome.text,
      outcome.metadata,
      model,
      0,
    );
    yield { event: 'message_stream', data: { token: outcome.text } };
    yield {
      event: 'message_complete',
      data: { content: outcome.text, messageId: saved.id },
    };

    // A tool ran on our infrastructure without a model call: logged at the
    // floor, as an approval is, so the turn appears in usage history.
    if (outcome.steps.length > 0) {
      await this.tokens.recordUsage(
        ctx.workspaceId,
        userId,
        1,
        'maestro_chat',
        {
          apiInputTokens: 0,
          apiOutputTokens: 0,
          outputLength: outcome.text.length,
        },
        { billable: !params.isByok },
      );
    }

    yield {
      event: 'done',
      data: {
        usage: EMPTY_USAGE,
        budget: await this.getUsage(ctx.workspaceId),
      },
    };
  }

  /**
   * What a preview card click does.
   *
   * - Save: create the draft.
   * - Schedule: with "confirm before sending" on, raise schedule_post's own
   *   confirm card for the picked time and write NOTHING; with it off, the
   *   click is the go-ahead and the post is scheduled.
   * - Publish: create the draft, then hand it to publish_post — whose own
   *   confirm card (or, with the setting off, whose own publish) is the ONE
   *   path to a public post. The card has no second, weaker route.
   *
   * Every write first claims the preview atomically, so one preview makes at
   * most one post however many times, or from however many tabs, it is
   * clicked. A failed write releases the claim.
   */
  private async performPostAction(params: {
    postAction: {
      messageId: string;
      action: PostCardAction;
      scheduledAt?: string;
    };
    conversationId: string;
    ctx: ToolContext;
    confirmBeforeSend: boolean;
    webSearchEnabled: boolean;
  }): Promise<{
    steps: { tool: string; data: unknown; isError: boolean }[];
    text: string;
    metadata?: Record<string, unknown>;
  }> {
    const { postAction, ctx, confirmBeforeSend } = params;

    const recent = await this.conversations.getRecentMessages(
      params.conversationId,
      HISTORY_LIMIT,
    );
    // Scoped to THIS conversation, so a message id from elsewhere is unknown.
    const source = recent.find((m) => m.id === postAction.messageId);
    const meta = (source?.metadata ?? null) as Record<string, unknown> | null;
    const preview = meta?.[PREVIEW_META_KEY];
    if (!source || source.role !== 'assistant' || !isPostPreview(preview)) {
      return {
        steps: [],
        text: 'That preview is no longer available. Ask me to draft the post again.',
      };
    }
    if (isPostPreviewCommit(meta?.[COMMIT_META_KEY])) {
      return {
        steps: [],
        text: 'That preview was already used, so nothing new was created.',
      };
    }

    const action = postAction.action;
    const scheduledAt =
      action === 'schedule'
        ? postAction.scheduledAt || preview.proposal.scheduledAt
        : null;
    if (action === 'schedule' && !scheduledAt) {
      return { steps: [], text: 'Pick a time on the card first.' };
    }

    const tools = this.buildTools({
      confirmBeforeSend,
      webSearchEnabled: params.webSearchEnabled,
    });
    const steps: { tool: string; data: unknown; isError: boolean }[] = [];

    // Schedule behind its confirm card: this click writes nothing. The card
    // names the preview, so approving it claims the preview then.
    if (action === 'schedule' && confirmBeforeSend) {
      const step = await this.runActionStep(
        tools,
        'schedule_post',
        proposalArgs(preview.proposal, scheduledAt),
        ctx,
      );
      if (isConfirmCard(step.data)) {
        // The preview being clicked IS the preview; a second one would be a
        // second set of buttons for the same post.
        delete (step.data as { postPreview?: unknown }).postPreview;
        steps.push(step);
        await this.supersedeQuestion(source.id, meta);
        return {
          steps,
          text: replyFor('schedule_post', step.data),
          metadata: {
            ...this.cardMetadata(step.data),
            [PREVIEW_SOURCE_META_KEY]: source.id,
          },
        };
      }
      steps.push(step);
      return { steps, text: replyFor('schedule_post', step.data) };
    }

    const claim: PostPreviewCommit = { action, at: new Date().toISOString() };
    const won = await this.conversations.claimMessageMetadataKey(
      source.id,
      COMMIT_META_KEY,
      claim as unknown as Record<string, unknown>,
    );
    if (!won) {
      return {
        steps: [],
        text: 'That preview was already used, so nothing new was created.',
      };
    }

    const createTool = action === 'schedule' ? 'schedule_post' : 'create_post';
    const created = await this.runActionStep(
      tools,
      createTool,
      { ...proposalArgs(preview.proposal, scheduledAt), confirmed: true },
      ctx,
    );
    steps.push(created);
    const postId = postIdOf(created.data);
    if (!postId) {
      await this.conversations.setMessageMetadataKey(
        source.id,
        COMMIT_META_KEY,
        null,
      );
      return { steps, text: replyFor(createTool, created.data) };
    }
    await this.conversations.setMessageMetadataKey(source.id, COMMIT_META_KEY, {
      ...claim,
      postId,
    } as unknown as Record<string, unknown>);
    await this.supersedeQuestion(source.id, meta);

    if (action === 'publish') {
      // Unconfirmed on purpose: publish_post decides, through the same gate
      // its own tool calls meet, whether a confirm card stands in the way.
      steps.push(
        await this.runActionStep(tools, 'publish_post', { postId }, ctx),
      );
    }

    const last = steps[steps.length - 1];
    return {
      steps,
      text: steps.map((s) => replyFor(s.tool, s.data)).join(' '),
      metadata: {
        ...this.cardMetadata(last.data),
        ...(steps.some((s) => refsOf(s.data).length > 0)
          ? {
              maestroRefs: mergeReferences(
                [],
                steps.flatMap((s) => refsOf(s.data)),
              ),
            }
          : {}),
      },
    };
  }

  /**
   * Run one tool for a card action, exactly as a model call would run it:
   * arguments through the tool's own schema (they came out of the database),
   * then `runTool`, which stamps a confirm card with the tool and arguments
   * that raised it.
   */
  private async runActionStep(
    tools: AgentToolDefinition[],
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<{ tool: string; data: unknown; isError: boolean }> {
    const def = tools.find((t) => t.name === name);
    if (!def) {
      return {
        tool: name,
        data: { ok: false, message: 'That action is not available.' },
        isError: true,
      };
    }
    const parsed = z
      .object(def.inputSchema as Record<string, z.ZodTypeAny>)
      .safeParse(args);
    if (!parsed.success) {
      this.logger.warn(
        `Post action rejected: stored args failed ${name} schema`,
      );
      return {
        tool: name,
        data: {
          ok: false,
          message:
            'That preview could not be read back. Ask me to draft the post again.',
        },
        isError: true,
      };
    }
    const outcome = await runTool(def, parsed.data, ctx);
    let data: unknown;
    try {
      data = JSON.parse(outcome.text);
    } catch {
      data = { ok: false, message: 'the action failed.' };
    }
    return {
      tool: name,
      data,
      isError: outcome.isError || failureOf(data) !== null,
    };
  }

  /** A confirm card as message metadata, so its approval can find it. */
  private cardMetadata(data: unknown): Record<string, unknown> {
    if (!isConfirmCard(data) || !isPendingAction(data.pendingAction)) return {};
    return {
      maestroQuestion: {
        questions: data.questions.map((q) => ({
          header: String(q.header || ''),
          question: String(q.question || ''),
          options: Array.isArray(q.options) ? q.options.map(String) : [],
          multiSelect: Boolean(q.multiSelect),
        })),
        pendingAction: data.pendingAction,
      },
    };
  }

  /**
   * Close a preview message's own confirm card once the preview has been
   * acted on another way — the model's "Schedule for 5pm?" card must not
   * still be answerable after the user picked 6pm on the preview.
   */
  private async supersedeQuestion(
    messageId: string,
    meta: Record<string, unknown> | null,
  ): Promise<void> {
    const question = meta?.maestroQuestion as
      | { pendingAction?: unknown }
      | undefined;
    if (!isPendingAction(question?.pendingAction) || meta?.maestroResolved) {
      return;
    }
    await this.conversations.setMessageMetadataKey(
      messageId,
      'maestroResolved',
      { approved: false, superseded: true, at: new Date().toISOString() },
    );
  }

  async *streamMessage(
    params: {
      conversationId: string;
      userId: string;
      message: string;
      model?: string;
      /** When not explicitly false, the agent confirms before outward sends. */
      confirmBeforeSend?: boolean;
      /** When explicitly false, the web_search tool is withheld this turn. */
      webSearch?: boolean;
      /** Files (images/PDF) attached to this turn. */
      attachments?: MaestroAttachment[];
      /** External channel this turn came from (bridge), if any. */
      sourceChannel?: 'telegram' | 'whatsapp';
      /** Fired the instant the inbound user turn is persisted (before the model
       *  runs) — bridge channels use this to push the user bubble live. */
      onUserMessagePersisted?: () => void;
      /** Set when this turn answers a confirm card rather than being typed. */
      approval?: { messageId: string; option: string };
      /**
       * Set when this turn is a click on a post preview card's Save /
       * Schedule / Publish button. Takes precedence over `approval`.
       */
      postAction?: {
        messageId: string;
        action: PostCardAction;
        scheduledAt?: string;
      };
      /** Which runtime answers this turn. Defaults to the Agent SDK. */
      runtime?: AgentRuntimeKind;
      /**
       * The screen the user is on. Present only for browser turns — its
       * absence is what tells the agent it has no UI to navigate.
       */
      pageContext?: {
        page: string;
        label: string;
        entity?: { kind: string; id: string };
      };
    },
    signal: AbortSignal,
  ): AsyncGenerator<MaestroSseEvent> {
    const { conversationId, userId, message } = params;
    const attachments =
      params.attachments && params.attachments.length > 0
        ? params.attachments
        : undefined;
    const confirmBeforeSend = params.confirmBeforeSend !== false;
    const webSearchEnabled = params.webSearch !== false;
    const model =
      params.model && ALLOWED_MODELS.has(params.model)
        ? params.model
        : DEFAULT_MODEL;

    const conversation = await this.conversations.findById(conversationId);
    if (conversation.userId !== userId) {
      throw new ForbiddenException('Not your conversation');
    }
    const ctx: ToolContext = {
      userId,
      workspaceId: conversation.workspaceId,
    };

    // Owning the conversation is not enough: the workspace may have removed
    // the caller since it was created. Re-check membership on every turn, so a
    // former member can neither read its data nor spend its tokens.
    try {
      await this.access.assertCan(ctx.workspaceId, userId, 'posts:draft');
    } catch (err) {
      if (err instanceof NotFoundException) {
        // assertCan answers 404 for both cases. Tell them apart: a member whose
        // role is too low has not left, and must not be told they did.
        const stillMember = await this.roles.getRole(ctx.workspaceId, userId);
        yield {
          event: 'error',
          data: {
            message: stillMember
              ? MAESTRO_ROLE_REFUSAL
              : NO_LONGER_MEMBER_MESSAGE,
          },
        };
        return;
      }
      throw err;
    }

    // Resolve the Anthropic credential BEFORE persisting anything. A
    // misconfigured deployment (no ANTHROPIC_API_KEY) must surface as a clean
    // error, not an uncaught throw mid-SSE that saves a user turn with no reply.
    // BYOK: when the workspace has its own Anthropic key, it pays Anthropic
    // directly, so this turn runs on that key and is NOT billed plan credits.
    const workspaceApiKey = await this.keys.getDecryptedKey(ctx.workspaceId);
    let auth: ReturnType<typeof resolveAgentAuth>;
    try {
      auth = resolveAgentAuth({ workspaceApiKey });
    } catch (err) {
      if (err instanceof MaestroAuthUnavailableError) {
        this.logger.error(`Maestro auth unavailable: ${err.message}`);
        yield {
          event: 'error',
          data: {
            message:
              "Maestro isn't configured on this server yet. Please contact support.",
          },
        };
        return;
      }
      throw err;
    }

    // Block the turn up front if the workspace has exhausted its AI-token
    // budget. A BYOK workspace is exempt: plan credits are not what pays for
    // its turns, so its own key must keep working past the plan allowance.
    const preBudget = await this.tokens.checkBudget(ctx.workspaceId);
    if (preBudget.exceeded && auth.keySource !== 'byok') {
      yield {
        event: 'error',
        data: {
          // Names the limit that bound and when it lifts: "wait for the
          // monthly reset" was false on a day the DAILY cap bound (audit #9).
          message: preBudget.message ?? 'You have no AI credits left.',
        },
      };
      return;
    }

    // Persist the user turn (with attachment + source metadata so the bubble
    // re-renders on reload), then load history (excluding the message just saved).
    const userMeta: Record<string, unknown> = {};
    if (attachments) userMeta.maestroAttachments = attachments;
    if (params.sourceChannel) userMeta.maestroSource = params.sourceChannel;
    await this.conversations.addMessage(
      conversationId,
      'user',
      message,
      Object.keys(userMeta).length > 0 ? userMeta : undefined,
    );
    // Signal listeners (bridge) that the user turn is now in the DB so an open
    // panel can show it immediately, without waiting for the model's reply.
    if (params.onUserMessagePersisted) {
      try {
        params.onUserMessagePersisted();
      } catch {
        // a notification hook must never break the turn
      }
    }
    // A click on a post preview card is performed HERE, not by the model:
    // the proposal is read back from the preview's own record and the tool
    // runs directly. It never falls through to a model turn — "Publish now"
    // handed to the model as text could be acted on some other post.
    if (params.postAction) {
      yield* this.runPostAction({
        postAction: params.postAction,
        conversationId,
        ctx,
        confirmBeforeSend,
        webSearchEnabled,
        model,
        userId,
        isByok: auth.keySource === 'byok',
      });
      return;
    }

    // An answer to a confirm card is performed HERE, not by the model. The
    // card recorded which tool asked and with what, so the approval re-invokes
    // that handler directly — the model used to have to infer the link from
    // chat text, and would re-ask instead of acting.
    if (params.approval) {
      const outcome = await this.resolveApproval({
        approval: params.approval,
        conversationId,
        ctx,
        confirmBeforeSend,
        webSearchEnabled,
      });
      if (outcome) {
        yield* this.completeApprovalTurn({
          conversationId,
          outcome,
          model,
          userId,
          ctx,
          isByok: auth.keySource === 'byok',
        });
        return;
      }
      // Could not be honoured (stale card, replay, failed validation) — fall
      // through to a normal turn so the user still gets a reply.
      this.logger.warn('Approval could not be resolved; running a normal turn');
    }

    const recent = await this.conversations.getRecentMessages(
      conversationId,
      HISTORY_LIMIT,
    );
    const history: ConversationTurn[] = recent
      .filter((m) => {
        if (m.role !== 'user' && m.role !== 'assistant') return false;
        if (m.content) return true;
        // Keep an image/file-only user turn (empty text) so its attachment URLs
        // still reach later turns.
        const atts = (m.metadata as { maestroAttachments?: unknown[] } | null)
          ?.maestroAttachments;
        return m.role === 'user' && Array.isArray(atts) && atts.length > 0;
      })
      .slice(0, -1)
      .map((m) => {
        let content = (m.content ?? '').trim();
        // Surface a past message's attachment URLs in the replayed transcript so
        // the agent can still FORWARD them on a LATER turn — e.g. after a
        // confirm card, which runs as a fresh turn where the original file is no
        // longer attached. Without this, "send the image I attached" → confirm →
        // "Yes" loses the URL because history is replayed as plain text.
        const atts = (
          m.metadata as {
            maestroAttachments?: { name: string; url: string }[];
          } | null
        )?.maestroAttachments;
        if (m.role === 'user' && Array.isArray(atts) && atts.length > 0) {
          const list = atts.map((a) => `${a.name} — ${a.url}`).join('; ');
          const note = `[Attached files (URLs for tool use only, do not paste in replies): ${list}]`;
          content = content ? `${content}\n${note}` : note;
        }

        // Replay what each [[ref:id]] in a past reply pointed at.
        //
        // Without this the markers come back as opaque text: the model can see
        // that it once wrote [[ref:10]] but not that it meant the Threads
        // channel, so on a follow-up it names the entity in prose and the user
        // loses the link. Restating the mapping lets it keep citing entities it
        // has already mentioned, without calling the tool again.
        const refs = (m.metadata as { maestroRefs?: EntityReference[] } | null)
          ?.maestroRefs;
        if (m.role === 'assistant' && Array.isArray(refs) && refs.length > 0) {
          const known = refs
            .map(
              (r) =>
                `${referenceMarker(r.id)} = ${r.label}` +
                (r.platform ? ` (${r.platform})` : '') +
                (r.status ? `, ${r.status}` : ''),
            )
            .join('; ');
          const note = `[Entities cited above — when you mention any of these again, cite it by its marker rather than writing the name as plain text: ${known}]`;
          content = content ? `${content}\n${note}` : note;
        }
        return { role: m.role as 'user' | 'assistant', content };
      });

    // The turn record.
    //
    // The assistant row is opened HERE, before the model runs, and finished in
    // place when the turn ends. It used to be inserted only once a reply
    // existed, which left a turn with no identity while it was the only thing
    // happening: a Stop produced text the client could not name, and a crash
    // or a deploy left a user question on disk with no reply and no trace that
    // anything had ever run — `finally` never fires for a killed process, so
    // nothing could tell an abandoned turn from one that was never asked.
    //
    // Opening it first gives the turn an id (emitted as `message_start`, the
    // id every later stop/continue/retry refers to) and a status a sweeper can
    // find. It also collapses the old insert-vs-insert race between the normal
    // save and the abort rescue: there is one row, and both paths update it.
    //
    // ⚠ Deliberately AFTER the history build above, which drops its last row
    // as "the user turn just persisted". Inserting before it would make this
    // empty row the one dropped, and replay the user's message twice.
    //
    // ⚠ Declared out here, but opened INSIDE the try below: the `finally` has
    // to be able to close this row, and a row created before the try would be
    // left `running` forever if the turn were stopped on the very first yield.
    const turnStartedAt = new Date().toISOString();
    let turnId: string | null = null;

    // First message in a fresh conversation → generate a title (Groq, concurrent
    // with the agent run so it adds no latency to the response stream).
    const isFirstTurn = history.length === 0 && !conversation.title;
    const titlePromise =
      isFirstTurn && this.groq.isReady()
        ? this.groq.generateConversationTitle(message).catch((err) => {
            this.logger.warn(`Title generation failed: ${err}`);
            return null;
          })
        : null;

    const abortController = new AbortController();
    signal.addEventListener('abort', () => abortController.abort());

    // STATIC stays first (cache-stable prefix). The bridge policy comes LAST so
    // it overrides the web-oriented "buttons/cards" wording for Telegram/WhatsApp.
    const promptParts: string[] = [STATIC_SYSTEM_PROMPT];
    // Tone comes from the USER row, never from the request body: the bridge
    // channels have no browser to send a preference from, and a setting the
    // caller could spoof is not a setting.
    // Wrapped, not just .catch()-ed: a reply style is a cosmetic preference,
    // so ANY failure to read it -- a DB blip, a missing row -- must degrade to
    // the old voice rather than take the whole chat turn down with it.
    const tone = await this.resolveTone(userId);
    const toneBlock = tonePolicy(tone);
    if (toneBlock) promptParts.push(toneBlock);
    if (confirmBeforeSend) promptParts.push(CONFIRM_BEFORE_SEND_POLICY);
    if (params.sourceChannel) {
      promptParts.push(bridgeChannelPolicy(params.sourceChannel));
    }
    // LAST, and deliberately so. Everything above is stable for this user, so
    // it stays a readable cache prefix; this block's text changes once a day.
    // Putting it last means the daily change invalidates nothing before it.
    promptParts.push(todayPolicy());
    // After today's date, for the same reason: it changes as the user moves
    // around the app, so it must not sit inside the cached prefix.
    const pageBlock = pagePolicy(params.pageContext);
    if (pageBlock) promptParts.push(pageBlock);
    const systemPrompt: string | string[] =
      promptParts.length === 1 ? promptParts[0] : promptParts;

    const input: AgentRunInput = {
      ctx,
      systemPrompt,
      history,
      userMessage: message,
      attachments,
      tools: this.buildTools({
        confirmBeforeSend,
        webSearchEnabled,
        // A page context means a browser sent this turn; the bridges send none.
        canNavigate: Boolean(params.pageContext),
      }),
      model,
      env: auth.env,
      abortController,
    };

    // Streamed text is filtered for the trailing `__FOLLOWUPS__ a | b | c` line:
    // we hold back a possible partial marker at the tail so it never flashes in
    // the UI, then split the suggestions off into a separate `followups` event.
    let raw = '';
    let emittedLen = 0;
    let markerIdx = -1;
    let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    // Captured from tool results so we can persist them in message metadata
    // (otherwise media/questions would vanish on reload).
    let maestroMedia: {
      items: unknown[];
      selectable: boolean;
      maxSelect: number | null;
    } | null = null;
    let maestroQuestion: {
      questions: {
        header: string;
        question: string;
        options: string[];
        multiSelect: boolean;
      }[];
      /** Present only on confirm-gate cards — what the card is waiting to do. */
      pendingAction?: PendingAction;
    } | null = null;
    let maestroWeb: { title: string; url: string; content: string }[] | null =
      null;
    // A post the model proposed — the card the user commits from. Like media
    // and questions, a later one in the same turn replaces an earlier one.
    let maestroPostPreview: PostPreview | null = null;
    // References accumulate across tool calls (unlike media/questions, where a
    // later result replaces an earlier one): asking about two things in one
    // turn must leave every named entity clickable.
    let maestroRefs: EntityReference[] = [];
    // Where this turn sent the user, if anywhere. Unlike refs this does NOT
    // accumulate: two navigations in one turn leave the user at the second,
    // so recording the first would point the record at a page they passed
    // through rather than the one they are on.
    let maestroNavigated: { destination: string; reason?: string } | null =
      null;

    // What the assistant has written so far, and whether it has been saved.
    // Both exist for the `finally` below: a stopped turn is torn down at a
    // `yield`, so the rescue there cannot see anything scoped inside the
    // try. `raw` is not usable for it — it is declared inside, and it also
    // still holds the follow-ups marker.
    let partialText = '';
    let savedAssistant = false;
    // Tells the `finally` whether the spend is already on the books, exactly
    // as `savedAssistant` does for the text. See `meterTurn` below.
    let metered = false;

    /**
     * Charge the workspace for what this turn really spent.
     *
     * Called on the normal path AND from the `finally`, because the tokens are
     * spent at Anthropic the moment the model runs — whether the turn then
     * completes, is stopped by the user, or dies on an error. Metering only on
     * success made Stop a way to use Maestro for free, and made a failed turn
     * a silent loss: real spend, no record.
     *
     * The agent's REAL token spend is converted to user tokens at 100:1
     * (rounded up, min 1) so a ~1,000-token turn costs 10. Raw counts are kept
     * in the log details.
     *
     * `metered` guards it the way `savedAssistant` guards the save: a Stop
     * landing after the normal call must not charge twice.
     */
    const meterTurn = async (outputLength: number): Promise<void> => {
      if (metered) return;
      // Nothing ran, nothing to charge — a turn refused before the model (or
      // aborted during the pre-flight) must not be billed the 1-token floor.
      if (usage.inputTokens === 0 && usage.outputTokens === 0) return;
      metered = true;
      const totalTokens = usage.inputTokens + usage.outputTokens;
      const billedTokens = Math.max(
        1,
        Math.ceil(totalTokens / AGENT_TOKENS_PER_USER_TOKEN),
      );
      // BYOK turns are LOGGED but not charged — the workspace already paid
      // Anthropic directly with its own key.
      const isByok = auth.keySource === 'byok';
      await this.tokens.recordUsage(
        ctx.workspaceId,
        userId,
        billedTokens,
        'maestro_chat',
        {
          apiInputTokens: usage.inputTokens,
          apiOutputTokens: usage.outputTokens,
          outputLength,
        },
        { billable: !isByok },
      );
    };

    // Both adapters implement the same port, so everything below — the SSE
    // translation, the media/question/reference extraction, persistence — is
    // shared. That is what makes the two tabs comparable.
    const runtime = this.runtimes.forKind(params.runtime ?? 'sdk');

    try {
      // The turn record.
      //
      // The assistant row is opened BEFORE the model runs and finished in
      // place when the turn ends. It used to be inserted only once a reply
      // existed, which left a turn with no identity while it was the only
      // thing happening: a Stop produced text the client could not name, and a
      // crash or a deploy left a user question on disk with no reply and no
      // trace that anything had ever run — `finally` never fires for a killed
      // process, so nothing could tell an abandoned turn from one that was
      // never asked.
      //
      // Opening it first gives the turn an id (emitted as `message_start`, the
      // id every later stop/continue/retry refers to) and a status a sweeper
      // can find. It also collapses the old insert-vs-insert race between the
      // normal save and the abort rescue: there is one row, and both paths
      // update it.
      const turnRow = await this.conversations.addMessage(
        conversationId,
        'assistant',
        null,
        {
          maestroTurn: {
            status: 'running' as const,
            startedAt: turnStartedAt,
            model,
          },
        },
        model,
      );
      turnId = turnRow.id;
      yield { event: 'message_start', data: { messageId: turnId } };

      for await (const ev of runtime.run(input)) {
        if (signal.aborted) break;
        switch (ev.type) {
          case 'thinking_delta':
            yield { event: 'thinking', data: { text: ev.text } };
            break;
          case 'text_delta': {
            raw += ev.text;
            if (markerIdx !== -1) break; // everything after the marker is followups
            const idx = raw.indexOf(FOLLOWUPS_MARKER);
            if (idx !== -1) {
              markerIdx = idx;
              if (idx > emittedLen) {
                yield {
                  event: 'message_stream',
                  data: { token: raw.slice(emittedLen, idx) },
                };
                emittedLen = idx;
              }
            } else {
              // Don't emit the last (marker length - 1) chars: could be a partial marker.
              const safeEnd = Math.max(
                emittedLen,
                raw.length - (FOLLOWUPS_MARKER.length - 1),
              );
              if (safeEnd > emittedLen) {
                yield {
                  event: 'message_stream',
                  data: { token: raw.slice(emittedLen, safeEnd) },
                };
                emittedLen = safeEnd;
              }
            }
            // Mirrored for the abort rescue in `finally`, which cannot see
            // `raw` — it is declared inside the try. Set HERE, after
            // `markerIdx` has been resolved for this chunk, so a turn
            // stopped mid-follow-ups saves its answer rather than one with
            // "FOLLOWUPS:" trailing it.
            partialText = markerIdx === -1 ? raw : raw.slice(0, markerIdx);
            break;
          }
          case 'tool_call':
            yield {
              event: 'tool_executing',
              data: { tool: ev.name, input: ev.input },
            };
            break;
          case 'tool_result': {
            const data = this.parseToolPayload(ev.output);
            if (data?.kind === 'media' && Array.isArray(data.items)) {
              maestroMedia = {
                items: data.items,
                selectable: Boolean(data.selectable),
                maxSelect: (data.maxSelect as number | null) ?? null,
              };
            } else if (
              data?.kind === 'question' &&
              Array.isArray(data.questions) &&
              data.questions.length > 0
            ) {
              maestroQuestion = {
                questions: data.questions.map((q) => {
                  const item = (q ?? {}) as Record<string, unknown>;
                  return {
                    header: String(item.header || ''),
                    question: String(item.question || ''),
                    options: Array.isArray(item.options)
                      ? item.options.map((o) => String(o))
                      : [],
                    multiSelect: Boolean(item.multiSelect),
                  };
                }),
                // Persisted so a later approval can re-invoke the exact
                // handler that asked. Absent for ask_user questions.
                ...(isPendingAction(data.pendingAction)
                  ? { pendingAction: data.pendingAction }
                  : {}),
              };
              // schedule_post with a stated time returns its confirm card
              // AND the preview whose picker that time pre-fills.
              if (isPostPreview(data.postPreview)) {
                maestroPostPreview = storedPreview(data.postPreview);
              }
            } else if (
              data?.kind === POST_PREVIEW_KIND &&
              isPostPreview(data)
            ) {
              maestroPostPreview = storedPreview(data);
            } else if (isReferencePayload(data)) {
              maestroRefs = mergeReferences(maestroRefs, data.refs);
            } else if (
              data?.kind === 'navigate' &&
              data.ok !== false &&
              typeof data.destination === 'string'
            ) {
              maestroNavigated = {
                destination: data.destination,
                ...(typeof data.reason === 'string' && data.reason
                  ? { reason: data.reason }
                  : {}),
              };
            } else if (data?.kind === 'web') {
              if (Array.isArray(data.images) && data.images.length > 0) {
                maestroMedia = {
                  items: data.images as unknown[],
                  selectable: false,
                  maxSelect: null,
                };
              }
              if (Array.isArray(data.results)) {
                maestroWeb = data.results as {
                  title: string;
                  url: string;
                  content: string;
                }[];
              }
            }
            yield {
              event: 'tool_result',
              data: { tool: ev.name, output: ev.output, isError: ev.isError },
            };
            break;
          }
          // Running spend, reported as the turn goes. Kept so a turn the user
          // stops is charged what it actually used — `done` never arrives for
          // one of those, and the tokens are spent regardless. The event is
          // cumulative, so this assigns rather than adds.
          case 'usage':
            usage = ev.usage;
            break;
          case 'done':
            usage = ev.usage;
            break;
          case 'error':
            yield { event: 'error', data: { message: ev.message } };
            return;
        }
      }

      // Flush any held-back display text when no marker was ever seen.
      if (markerIdx === -1 && raw.length > emittedLen) {
        yield {
          event: 'message_stream',
          data: { token: raw.slice(emittedLen) },
        };
      }

      const displayText = (
        markerIdx === -1 ? raw : raw.slice(0, markerIdx)
      ).trim();
      const followups =
        markerIdx === -1
          ? []
          : raw
              .slice(markerIdx + FOLLOWUPS_MARKER.length)
              .split('|')
              .map((s) =>
                s
                  .trim()
                  .replace(/^[-•\d.)\s]+/, '')
                  .trim(),
              )
              .filter(Boolean)
              .map(withoutCadenceJudgement)
              .slice(0, 4);

      const hasRefs = maestroRefs.length > 0;
      const metadata =
        maestroMedia ||
        maestroQuestion ||
        maestroWeb ||
        hasRefs ||
        maestroNavigated ||
        maestroPostPreview
          ? {
              ...(maestroMedia ? { maestroMedia } : {}),
              ...(maestroQuestion ? { maestroQuestion } : {}),
              ...(maestroWeb ? { maestroWeb } : {}),
              // Without this a reference renders live but dies on reload —
              // the marker would survive in the text with nothing to resolve it.
              ...(hasRefs ? { maestroRefs } : {}),
              // Same reason, for the same failure: the navigation itself is
              // gone the moment it happens, so a turn that moved the user
              // would come back from history looking like it did nothing.
              ...(maestroNavigated ? { maestroNavigated } : {}),
              // The proposal a card click commits from. Without it on the
              // record, the card's buttons would have nothing to act on.
              ...(maestroPostPreview
                ? { [PREVIEW_META_KEY]: maestroPostPreview }
                : {}),
            }
          : undefined;

      // Non-null from here: the row is opened at the top of this try, and a
      // failure to open it throws rather than falling through.
      const rowId = turnId;

      if (
        displayText ||
        maestroMedia ||
        maestroQuestion ||
        maestroWeb ||
        maestroNavigated ||
        maestroPostPreview
      ) {
        // Finish the row this turn opened, rather than inserting a second one.
        await this.conversations.updateMessage(rowId, {
          content: displayText || null,
          metadata: {
            ...(metadata ?? {}),
            maestroTurn: {
              status: 'complete' as const,
              startedAt: turnStartedAt,
              endedAt: new Date().toISOString(),
              model,
            },
          },
          tokenCount: usage.outputTokens,
        });
        // Tells the abort rescue in `finally` that this turn is already on
        // disk. Without it, a Stop pressed between this line and the end
        // of the generator would overwrite the finished answer with the
        // partial text it had buffered.
        savedAssistant = true;
        yield {
          event: 'message_complete',
          data: { content: displayText, messageId: rowId },
        };
      } else {
        // The turn produced nothing to show — no text, no media, no question.
        // Its row was opened before the model ran, so leaving it would render
        // as an empty bubble forever. Drop it; the transcript is unchanged
        // from how this case behaved before the row existed at all.
        savedAssistant = true;
        await this.conversations.deleteMessage(rowId);
      }
      await meterTurn(displayText.length);

      if (followups.length > 0) {
        yield { event: 'followups', data: { suggestions: followups } };
      }

      if (titlePromise) {
        const title = await titlePromise;
        if (title) {
          await this.conversations.updateTitle(conversationId, title);
          yield { event: 'title', data: { title } };
        }
      }

      const budget = await this.getUsage(ctx.workspaceId);
      yield { event: 'done', data: { usage, budget } };
    } catch (err) {
      if (signal.aborted) return;
      this.logger.error(`streamMessage failed: ${err}`);
      yield {
        event: 'error',
        data: {
          message: err instanceof Error ? err.message : 'Maestro failed',
        },
      };
    } finally {
      // A STOPPED turn still keeps what it wrote.
      //
      // When the user presses Stop the controller breaks out of its
      // `for await`, and breaking a for-await calls `.return()` on this
      // generator — so it dies at whichever `yield` it is sitting on and
      // the save further down never runs at all. The text was on screen,
      // and it was gone on reload: a question with no reply.
      //
      // `finally` is the only place that survives that teardown, which is
      // why the save cannot simply be moved earlier. Guarded on
      // `savedAssistant` so a turn that already finished its row above is
      // left alone.
      //
      // ⚠ NOT guarded on `signal.aborted` any more. The row is opened before
      // the model runs, so whatever ends the turn early — a Stop, or a model
      // error that returns from the catch — has to close it. Keyed on abort
      // alone, an errored turn would leave a `running` row behind for the
      // sweeper to mop up minutes later, when the outcome is known right here.
      //
      // Nothing is yielded here: the consumer has already stopped reading,
      // and a yield in a finally during teardown is discarded anyway.
      // `turnId` is null when the turn never got as far as opening its row —
      // the insert itself failed. There is nothing to close in that case.
      if (!savedAssistant && turnId) {
        const openRowId = turnId;
        const rescued = partialText.trim();
        try {
          if (rescued) {
            await this.conversations.updateMessage(openRowId, {
              content: rescued,
              metadata: {
                // Kept alongside the status: the frontend and the stopped
                // strip both read this flag, and old rows only have it.
                ...(signal.aborted ? { maestroStopped: true } : {}),
                maestroTurn: {
                  status: signal.aborted
                    ? ('stopped' as const)
                    : ('failed' as const),
                  startedAt: turnStartedAt,
                  endedAt: new Date().toISOString(),
                  model,
                },
              },
              tokenCount: usage.outputTokens,
            });
          } else {
            // Stopped or failed before a single word was written. There is
            // nothing to show, so the row it opened is removed rather than
            // left as an empty bubble — the same outcome as before turn rows
            // existed, where nothing was saved in this case either.
            await this.conversations.deleteMessage(openRowId);
          }
        } catch (err) {
          // Never let the rescue break the teardown it is running inside.
          this.logger.error(`failed to save stopped turn: ${err}`);
        }
      }

      // And it is still PAID for. The tokens were spent at Anthropic the
      // moment the model ran, so a turn that was stopped, or that died on an
      // error before reaching the normal call, must still be charged — the
      // same teardown that skipped the save skips the metering.
      //
      // Leaving it on the success path alone made Stop a way to use Maestro
      // for nothing: press it on every turn and the real cost is ours while
      // the credit count never moves. `meterTurn` is idempotent, so the
      // normal path having already charged is simply a no-op here.
      try {
        await meterTurn(partialText.trim().length);
      } catch (err) {
        // Same rule as the save above: never break the teardown.
        this.logger.error(`failed to meter turn: ${err}`);
      }
    }
  }
}
