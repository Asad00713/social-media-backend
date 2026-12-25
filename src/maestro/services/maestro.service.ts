import {
  Injectable,
  Logger,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  Optional,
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
import {
  MaestroQueueService,
  messageQueueEnabled,
} from './maestro-queue.service';
import {
  createSteeringQueue,
  QueuedMessageTriageService,
  type QueueClassifier,
} from './queued-message-triage';
import { assembleMaestroTools } from '../tools/assemble';
import { MAESTRO_MODELS } from '../maestro-models';
import { gateTools } from '../tools/capability-gate';
import { MaestroToolFeatures } from '../tools/tool-features.service';
import { MaestroCollabServices } from '../tools/post-collab.shared';
import { MaestroComposeDeps } from '../tools/compose.deps';
import { postResultOf, type MaestroPostResult } from './post-results';
import {
  maestroPlanOf,
  planChecklistText,
  planHistoryNote,
  storedPlanOf,
  type MaestroPlan,
} from './maestro-plan';
import {
  generatedImagePicksIn,
  generatedImagesHistoryNote,
  generatedImagesOf,
  withGeneratedImagePicks,
  type KnownGeneratedImage,
} from './generated-image-picks';
import { carriedPlan } from './plan-continuation';
import { flushEnd, storedToolTextOffsets } from './tool-text-offsets';
import {
  generatedImageBatchOf,
  generatedImageOf,
  type MaestroGeneratedImage,
  type MaestroGeneratedImageBatch,
} from './generated-images';
import {
  maestroChartOf,
  maestroFileOf,
  mergeWebSources,
  type MaestroChart,
  type MaestroFile,
  type MaestroWebSource,
} from './maestro-artifacts';
import { chartSummaryText } from '../tools/show-chart.tools';
import { MaestroChannelAdminServices } from '../tools/channel-admin.shared';
import {
  NO_LONGER_MEMBER_MESSAGE,
  WorkspaceAccessService,
} from '../../workspace-members/workspace-access.service';
import { isPendingAction, type PendingAction } from '../tools/confirm';
import {
  mergeReferences,
  isReferencePayload,
  referenceMarker,
  type EntityReference,
} from '../tools/references';
import { ChannelService } from '../../channels/services/channel.service';
import { CampaignsService } from '../../campaigns/campaigns.service';
import { MediaItemService } from '../../media-library/services/media-item.service';
import { MaestroInboxActionServices } from '../tools/inbox-actions.deps';
import { TemplateService } from '../../media-library/services/template.service';
import { TextSnippetService } from '../../media-library/services/text-snippet.service';
import { SavedLinkService } from '../../media-library/services/saved-link.service';
import { CategoryService } from '../../media-library/services/category.service';
import { LibraryIngestService } from '../../media-library/services/library-ingest.service';
import { MediaUsageService } from '../../media-library/services/media-usage.service';
import { RecycleBinService } from '../../media-library/services/recycle-bin.service';
import { MediaSourcesService } from '../../media-sources/media-sources.service';
import { BrandVoiceService } from '../../brand-voice/brand-voice.service';
import { BrandKitService } from '../../brand-kit/brand-kit.service';
import { HomeService } from '../../home/home.service';
import { FirstWeekService } from '../../first-week/first-week.service';
import { AiTokenService } from '../../ai/services/ai-token.service';
import { ImageGenerationService } from '../../ai/image-generation/image-generation.service';
import { InsightsService } from '../../insights/insights.service';
import { AudienceService } from '../../insights/audience/audience.service';
import { ReportsService } from '../../insights/reports/reports.service';
import { InsightsChannelsRepository } from '../../insights/insights-channels.repository';
import { SubscriptionLookupService } from '../../billing/services/subscription-lookup.service';
import { MaestroAccountToolServices } from '../tools/account-tool-services';
import type { AccountToolDeps } from '../tools/assemble';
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
  MaestroVoiceNote,
  QueuedUserMessage,
  ToolContext,
  ToolProgressData,
} from '../maestro.types';
import { withToolProgress } from '../runtime/tool-progress';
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
const ALLOWED_MODELS = new Set<string>(MAESTRO_MODELS);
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
  | {
      event: 'tool_executing';
      data: {
        /** The tool call's id (the model's tool_use id); tool_result repeats it. */
        id: string;
        tool: string;
        input: unknown;
        /**
         * Characters of reply text sent in `message_stream` before this call
         * started — where the call sits in the text (see tool-text-offsets.ts).
         */
        textOffset: number;
      };
    }
  | {
      event: 'tool_result';
      data: { id: string; tool: string; output: unknown; isError: boolean };
    }
  | { event: 'message_stream'; data: { token: string } }
  /**
   * A running tool's progress (generate_images: a full snapshot of every
   * item on each status change). Live only; never stored.
   */
  | { event: 'tool_progress'; data: ToolProgressData }
  /**
   * The turn's assistant row has been opened; this is its id.
   *
   * Emitted before any text, so a client knows what to call the reply it is
   * about to receive even if the turn is stopped mid-stream — `message_complete`
   * carries the same id, and never arrives on an abort.
   */
  | { event: 'message_start'; data: { messageId: string } }
  /**
   * A message the user queued while this turn ran reached the model, mid-turn.
   * `at` is the 0-based index of the last tool call before it (counted over
   * this turn's `tool_executing` events), so the client can place it there.
   */
  | {
      event: 'queued_message_taken';
      data: { id: string; text: string; at: number };
    }
  | { event: 'message_complete'; data: { content: string; messageId: string } }
  | { event: 'followups'; data: { suggestions: string[] } }
  | { event: 'title'; data: { title: string } }
  | {
      event: 'done';
      data: {
        usage: { inputTokens: number; outputTokens: number; costUsd: number };
        budget: MaestroBudget;
        /**
         * Queued messages the turn never reached, in order. Gone from the
         * server; the client puts them back in its own queue and sends the
         * first as a normal message. Always present, often empty.
         */
        queue: QueuedUserMessage[];
      };
    }
  /**
   * `queue` is present when the turn had opened its queue: what was still
   * waiting, handed back as on `done`. A turn refused before it started has
   * no queue and no such field.
   */
  | {
      event: 'error';
      data: { message: string; queue?: QueuedUserMessage[] };
    };

/** A taken queued message, as stored on the assistant row's metadata. */
export interface MaestroInjectedMessage {
  id: string;
  text: string;
  at: number;
}

/**
 * The `maestroInjectedMessages` of a stored row, read defensively: metadata
 * is JSONB anyone's old code may have written, so anything malformed is
 * skipped rather than trusted.
 */
export function injectedMessagesOf(
  metadata: unknown,
): MaestroInjectedMessage[] {
  const raw = (metadata as { maestroInjectedMessages?: unknown } | null)
    ?.maestroInjectedMessages;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: unknown) => {
    const m = item as Partial<MaestroInjectedMessage> | null;
    return m &&
      typeof m.id === 'string' &&
      typeof m.text === 'string' &&
      typeof m.at === 'number'
      ? [{ id: m.id, text: m.text, at: m.at }]
      : [];
  });
}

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

/**
 * A bridge turn's media: the pictures generate_image made first (they are
 * what the person asked for), then any stock/web grid. Undefined when none.
 */
function withGenerated(
  media: HeadlessMediaItem[] | undefined,
  generated: HeadlessMediaItem[],
): HeadlessMediaItem[] | undefined {
  if (generated.length === 0) return media;
  return [...generated, ...(media ?? [])];
}

/** A bridge reply's text with the turn's chart summaries after it. */
function withChartLines(text: string, charts: string[]): string {
  return [text, ...charts].filter(Boolean).join('\n\n');
}

/**
 * A bridge reply's text with the turn's plan after it, as a short text
 * checklist: once per reply, the last snapshot (each update_plan call sends
 * the whole plan, so the last one is where the turn left it).
 */
export function withPlanChecklist(
  text: string,
  plan: MaestroPlan | null,
): string {
  if (!plan) return text;
  return [text, planChecklistText(plan)].filter(Boolean).join('\n\n');
}

/**
 * How a confirm card may be approved from a chat bridge.
 *  - 'typed-yes': the bridge may offer the options and send the pick back as an
 *    approval (`runHeadlessTurn({ approval })`).
 *  - 'web-only': no buttons on the bridge; the card is approved in the web app.
 */
export type HeadlessApprovalMode = 'typed-yes' | 'web-only';

/** The confirm card behind a headless question, when it is one. */
export interface HeadlessConfirm {
  /**
   * The assistant message the card was saved on — what an approval names.
   * Absent when the turn failed before its message was saved.
   */
  messageId?: string;
  /** The option that means "go ahead". */
  yesLabel: string;
  approval: HeadlessApprovalMode;
}

/** Result of a headless turn — text plus any question/media the agent emitted. */
export interface HeadlessTurnResult {
  text: string;
  question?: HeadlessQuestionSet;
  media?: HeadlessMediaItem[];
  /** Present only when `question` is a confirm card awaiting approval. */
  confirm?: HeadlessConfirm;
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
    // Parity phase 3: library writes, cloud import, brand, home, insights, reports.
    private readonly libraryIngest: LibraryIngestService,
    private readonly libraryUsage: MediaUsageService,
    private readonly libraryBin: RecycleBinService,
    private readonly mediaSources: MediaSourcesService,
    private readonly brandVoice: BrandVoiceService,
    private readonly brandKit: BrandKitService,
    private readonly home: HomeService,
    private readonly firstWeek: FirstWeekService,
    private readonly aiTokens: AiTokenService,
    private readonly insights: InsightsService,
    private readonly audience: AudienceService,
    private readonly reports: ReportsService,
    private readonly insightsChannels: InsightsChannelsRepository,
    private readonly subscriptions: SubscriptionLookupService,
    // Versions, team comments, planner notes and approvals (one provider).
    private readonly collab: MaestroCollabServices,
    // Parity phase 5: workspace, team, notifications, account, billing,
    // integrations, Maestro settings, help.
    private readonly accountTools: MaestroAccountToolServices,
    // Channels, connect links, Discord inbox, WhatsApp templates (one provider).
    private readonly channelAdmin: MaestroChannelAdminServices,
    // generate_image: FLUX.2 on Workers AI + the hidden prompt enhancer.
    private readonly imageGeneration: ImageGenerationService,
    // Optional so specs that build the service by hand keep compiling; in the
    // app it is always provided (MaestroModule), and without it no plan or
    // launch gate would be checked.
    @Optional() private readonly toolFeatures?: MaestroToolFeatures,
    // Optional for the same reason; always provided by MaestroModule.
    @Optional() private readonly compose?: MaestroComposeDeps,
    // Optional for the same reason; MaestroModule always provides it.
    @Optional() private readonly inboxActions?: MaestroInboxActionServices,
    // The mid-turn message queue (Redis). Optional for the same reason; when
    // absent a turn simply runs without one.
    @Optional() private readonly messageQueue?: MaestroQueueService,
    // Steer-or-separate judge for queued messages. Optional for the same
    // reason; MaestroModule always provides it.
    @Optional() private readonly queueTriage?: QueuedMessageTriageService,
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
    /**
     * Set when this turn answers a confirm card (a bridge user picked an
     * option). Resolved by the server exactly like a web-panel answer.
     */
    approval?: { messageId: string; option: string };
    /**
     * Files the bridge stored for this turn (WhatsApp agent media). Image/PDF
     * are read by the model exactly like a web attachment; the other kinds
     * are named to it by URL (see runtime/attachment-content.ts).
     */
    attachments?: MaestroAttachment[];
    /** Set when the message text is a voice note's transcript. */
    voiceNote?: MaestroVoiceNote;
  }): Promise<HeadlessTurnResult> {
    const controller = new AbortController();
    let streamed = '';
    let final = '';
    let messageId: string | undefined;
    let question: HeadlessQuestionSet | undefined;
    let confirm: Omit<HeadlessConfirm, 'messageId'> | undefined;
    let media: HeadlessMediaItem[] | undefined;
    const generatedMedia: HeadlessMediaItem[] = [];
    // A chart cannot be drawn on a chat bridge: its summary is sent as text.
    const chartLines: string[] = [];
    // Nor can the plan card: its last snapshot goes out as a text checklist.
    let plan: MaestroPlan | null = null;
    for await (const ev of this.streamMessage(
      {
        conversationId: params.conversationId,
        userId: params.userId,
        message: params.message,
        confirmBeforeSend: params.confirmBeforeSend ?? true,
        sourceChannel: params.sourceChannel,
        onUserMessagePersisted: params.onUserMessagePersisted,
        ...(params.approval ? { approval: params.approval } : {}),
        ...(params.attachments?.length
          ? { attachments: params.attachments }
          : {}),
        ...(params.voiceNote ? { voiceNote: params.voiceNote } : {}),
      },
      controller.signal,
    )) {
      if (ev.event === 'message_stream') {
        streamed += ev.data.token;
      } else if (ev.event === 'message_complete') {
        final = ev.data.content;
        messageId = ev.data.messageId;
      } else if (ev.event === 'tool_result' && !ev.data.isError) {
        const data = this.parseToolPayload(ev.data.output);
        if (!data) continue;
        // A made picture goes out as a real image on the bridge. Appended,
        // not replacing: two generate_image calls send two pictures.
        const generated = generatedImageOf(ev.data.tool, data);
        if (generated?.ok && generated.image) {
          generatedMedia.push({
            url: generated.image.url,
            title: generated.prompt,
          });
          continue;
        }
        // A made file goes out as a document where the bridge can send one
        // (the WhatsApp agent), else as its link.
        const file = maestroFileOf(ev.data.tool, data);
        if (file) {
          generatedMedia.push({ url: file.url, title: file.name });
          continue;
        }
        const chart = maestroChartOf(ev.data.tool, data);
        if (chart) {
          chartLines.push(chartSummaryText(chart));
          continue;
        }
        const snapshot = maestroPlanOf(ev.data.tool, data);
        if (snapshot) {
          plan = snapshot;
          continue;
        }
        // A batch: every image that was made goes out, in order (the bridge's
        // own media cap sends the rest as links).
        const batch = generatedImageBatchOf(ev.data.tool, data);
        if (batch) {
          for (const item of batch.items) {
            if (item.ok && item.image) {
              generatedMedia.push({ url: item.image.url, title: item.prompt });
            }
          }
          continue;
        }
        if (data.kind === 'question') {
          const qs = this.normalizeHeadlessQuestions(data);
          if (qs) {
            question = qs;
            // A later question replaces an earlier one, card-ness included.
            confirm = this.headlessConfirmOf(data);
          }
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
            withPlanChecklist(
              withChartLines((final || streamed).trim(), chartLines),
              plan,
            ) || "Sorry — I hit an error and couldn't finish that.",
          question,
          media: withGenerated(media, generatedMedia),
          // Never saved, so there is no message an approval could name.
          ...(confirm ? { confirm } : {}),
        };
      }
    }
    return {
      text: withPlanChecklist(
        withChartLines((final || streamed).trim(), chartLines),
        plan,
      ),
      question,
      media: withGenerated(media, generatedMedia),
      ...(confirm ? { confirm: { ...confirm, messageId } } : {}),
    };
  }

  /**
   * The approval facts of a confirm card, or undefined for an ask_user
   * question. Anything but an explicit 'typed-yes' on an untainted card is
   * 'web-only': a bridge must never offer a release the policy did not grant.
   */
  private headlessConfirmOf(
    data: Record<string, unknown>,
  ): Omit<HeadlessConfirm, 'messageId'> | undefined {
    if (!isPendingAction(data.pendingAction)) return undefined;
    const typedYes = data.approval === 'typed-yes' && data.tainted !== true;
    return {
      yesLabel: data.pendingAction.yesLabel,
      approval: typedYes ? 'typed-yes' : 'web-only',
    };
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

  /** The caller's email, or undefined when it cannot be read. */
  private async resolveEmail(userId: string): Promise<string | undefined> {
    try {
      const user = await this.usersService.findOne(userId);
      return user.email || undefined;
    } catch {
      return undefined;
    }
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
          imageGeneration: { images: this.imageGeneration },
          exportFile: { storage: this.r2 },
          viewMedia: { items: this.libraryItems, posts: this.posts },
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
          collab: this.collab,
          channelAdmin: this.channelAdmin,
          library: {
            items: this.libraryItems,
            templates: this.libraryTemplates,
            snippets: this.librarySnippets,
            links: this.libraryLinks,
            categories: this.libraryCategories,
            usage: this.libraryUsage,
          },
          libraryManage: {
            ingest: this.libraryIngest,
            trackStockDownload: (location) =>
              this.unsplash.trackDownload(location),
            items: this.libraryItems,
            templates: this.libraryTemplates,
            snippets: this.librarySnippets,
            links: this.libraryLinks,
            usage: this.libraryUsage,
            categories: this.libraryCategories,
            bin: this.libraryBin,
          },
          cloudImport: { sources: this.mediaSources, channels: this.channels },
          brand: { voice: this.brandVoice, kit: this.brandKit },
          home: {
            home: this.home,
            firstWeek: this.firstWeek,
            aiUsage: this.aiTokens,
          },
          insights: {
            insights: this.insights,
            audience: this.audience,
            channels: this.insightsChannels,
            plan: this.subscriptions,
          },
          reports: { reports: this.reports },
          compose: this.compose,
          inboxActions: this.inboxActions,
          account: this.accountToolDeps(),
        },
        {
          webSearchEnabled: opts.webSearchEnabled,
          canNavigate: opts.canNavigate,
        },
      ),
      // Every tool runs under its policy: a WRITE is held to the same
      // workspace role as the REST route that does the same thing, and an R2
      // action shows a card unless the SERVER released it (ctx.approved).
      {
        access: this.access,
        features: this.toolFeatures,
        confirmBeforeSend: opts.confirmBeforeSend,
      },
    );
  }

  /**
   * The parity phase 5 tools' deps: the injected services, plus this
   * service's own key, tone and usage methods for maestro_settings (they
   * carry the same access checks as the REST routes that call them).
   */
  private accountToolDeps(): AccountToolDeps {
    const s = this.accountTools;
    return {
      workspace: {
        workspaces: this.workspaceService,
        myWorkspaces: s.myWorkspaces,
      },
      team: { members: s.members, inviteLinks: s.inviteLinks },
      notifications: {
        notifications: s.notifications,
        gateway: s.notificationsGateway,
        preferences: s.notificationPreferences,
        pause: s.notificationPause,
        routes: s.notificationRoutes,
      },
      account: {
        users: this.usersService,
        preferences: s.userPreferences,
        marketing: s.marketing,
        r2: this.r2,
      },
      billing: {
        overview: s.billingOverview,
        plans: s.planChange,
        subscription: s.subscription,
        addons: s.addons,
        usage: s.usage,
      },
      integrations: {
        channels: this.channels,
        disconnects: s.disconnects,
        calendars: s.calendars,
      },
      maestroSettings: {
        getTone: (userId) => this.getTone(userId),
        setTone: (userId, tone) => this.setTone(userId, tone),
        getUsage: (workspaceId) => this.getUsage(workspaceId),
        getKeyStatus: (userId, workspaceId) =>
          this.getKeyStatus(userId, workspaceId),
        removeKey: (userId, workspaceId) =>
          this.removeOwnKey(userId, workspaceId),
        listBridges: (userId) => s.bridges.listLinks(userId),
        disconnectWhatsAppAgent: (userId) => s.whatsappAgent.disconnect(userId),
      },
      help: {
        feedback: s.feedback,
        users: this.usersService,
        supportEmail: s.links?.supportEmail() ?? 'support@schedura.ai',
      },
    };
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
    // have been through the database since they were captured. No
    // `confirmed` is added: the release is `ctx.approved` below, which only
    // this path sets — gateTools ignores a `confirmed` in the arguments.
    const parsed = z
      .object(tool.inputSchema as Record<string, z.ZodTypeAny>)
      .safeParse(pending.args);
    if (!parsed.success) {
      this.logger.warn(
        `Approval rejected: stored args failed ${pending.tool} schema`,
      );
      return null;
    }

    // A handler may THROW, notably the role check in gateTools when the
    // caller's role no longer allows this action. That must come back as a
    // failed result the reply can explain, not end the stream.
    let result: unknown;
    try {
      result = await tool.handler(parsed.data, { ...ctx, approved: true });
    } catch (err) {
      result = {
        ok: false,
        message: err instanceof Error ? err.message : 'the action failed.',
      };
    }
    await this.conversations.setMessageMetadata(approval.messageId, {
      ...(meta ?? {}),
      maestroResolved: { approved: true, at: new Date().toISOString() },
    });
    return { approved: true, result, tool: pending.tool };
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
          // No model ran, so no queue was opened.
          queue: [],
        },
      };
      return;
    }

    const tool = outcome.tool ?? 'action';
    // No model ran, so there is no tool_use id: the call is named after the
    // card it answers, and nothing was written before it.
    const callId = `approval:${tool}`;
    yield {
      event: 'tool_executing',
      data: { id: callId, tool, input: {}, textOffset: 0 },
    };
    const output = [
      { type: 'text', text: JSON.stringify(outcome.result ?? {}) },
    ];
    const failed = isFailedToolResult(outcome.result);
    yield {
      event: 'tool_result',
      data: { id: callId, tool, output, isError: failed },
    };

    const text = failed
      ? `That did not go through: ${failureMessage(outcome.result)}`
      : 'Done — sent.';
    // An approved schedule/publish draws the post card live; stored so the
    // card is still there on reload (see post-results.ts).
    const postResult = postResultOf(outcome.tool, outcome.result);
    const saved = await this.conversations.addMessage(
      conversationId,
      'assistant',
      text,
      postResult ? { maestroPostResults: [postResult] } : undefined,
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
        queue: [],
      },
    };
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
      /** Files attached to this turn (web: images/PDF; bridge: any kind). */
      attachments?: MaestroAttachment[];
      /** The message is this voice note's transcript (bridge only). */
      voiceNote?: MaestroVoiceNote;
      /** External channel this turn came from (bridge), if any. */
      sourceChannel?: 'telegram' | 'whatsapp';
      /** Fired the instant the inbound user turn is persisted (before the model
       *  runs) — bridge channels use this to push the user bubble live. */
      onUserMessagePersisted?: () => void;
      /** Set when this turn answers a confirm card rather than being typed. */
      approval?: { messageId: string; option: string };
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
      surface: params.sourceChannel ?? 'web',
      // Shared by every tool call of this turn (the object, not a copy), so a
      // read of outside content marks every later card in the turn.
      turn: { tainted: false, startedAt: new Date().toISOString() },
    };

    // Owning the conversation is not enough: the workspace may have removed
    // the caller since it was created. Re-check membership on every turn, so a
    // former member can neither read its data nor spend its tokens. The role
    // it resolves is kept on ctx for tools that apply ownership rules.
    try {
      ctx.role = await this.access.assertCan(
        ctx.workspaceId,
        userId,
        'posts:draft',
      );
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

    // The caller's email, for the tester allowlists behind launch-gated
    // tools. A failed lookup only leaves it unset — a gate that needs it then
    // refuses, which is the safe side.
    ctx.email = await this.resolveEmail(userId);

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
    if (params.voiceNote) userMeta.maestroVoiceNote = params.voiceNote;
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
    // Pictures the recent replies made, so a message that picks one ("Use
    // this image: <url>") can be told which Library item it is (see
    // generated-image-picks.ts). Every reply in the window counts — a picture
    // with no text beside it too, though such a reply is not replayed — and
    // order does not matter: a message can only name a picture made before it.
    const knownImages: KnownGeneratedImage[] = recent
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => generatedImagesOf(m.metadata));
    // The plan the last reply left, when this message carries it on: a turn
    // that does so without ticking it is still held to it
    // (plan-continuation.ts, carriedPlan).
    const lastReply = [...recent].reverse().find((m) => m.role === 'assistant');
    const priorPlan = carriedPlan(
      lastReply ? storedPlanOf(lastReply.metadata) : null,
      {
        asked: Boolean(
          (lastReply?.metadata as { maestroQuestion?: unknown } | null)
            ?.maestroQuestion,
        ),
        picked: generatedImagePicksIn(message, knownImages).length > 0,
      },
    );
    if (priorPlan && ctx.turn) ctx.turn.priorPlan = priorPlan;
    const history: ConversationTurn[] = recent
      .filter((m) => {
        if (m.role !== 'user' && m.role !== 'assistant') return false;
        if (m.content) return true;
        // A reply with no text still carries what the user added mid-turn.
        if (m.role === 'assistant' && injectedMessagesOf(m.metadata).length) {
          return true;
        }
        // A checkpoint reply may be cards only (a plan and a picture grid):
        // its plan note is what a later turn resumes from.
        if (m.role === 'assistant' && storedPlanOf(m.metadata)) return true;
        // Keep an image/file-only user turn (empty text) so its attachment URLs
        // still reach later turns.
        const atts = (m.metadata as { maestroAttachments?: unknown[] } | null)
          ?.maestroAttachments;
        return m.role === 'user' && Array.isArray(atts) && atts.length > 0;
      })
      .slice(0, -1)
      .map((m) => {
        let content = (m.content ?? '').trim();
        if (m.role === 'user') {
          content = withGeneratedImagePicks(content, knownImages);
        }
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

        // What the user typed while this reply was being written. The model
        // saw it then; without restating it a later turn would not know the
        // user ever said it (it lives only on this row's metadata).
        const injected =
          m.role === 'assistant' ? injectedMessagesOf(m.metadata) : [];
        if (injected.length > 0) {
          const said = injected.map((i) => JSON.stringify(i.text)).join('; ');
          const note = `[While this reply was being written, the user also said: ${said}]`;
          content = content ? `${note}\n${content}` : note;
        }
        // Files a past reply made (export_file): their URLs, so a later turn
        // can send or attach one without exporting it again.
        const files = (m.metadata as { maestroFiles?: MaestroFile[] } | null)
          ?.maestroFiles;
        if (m.role === 'assistant' && Array.isArray(files) && files.length) {
          const list = files
            .filter((f) => f && typeof f.url === 'string')
            .map((f) => `${f.name} — ${f.url}`)
            .join('; ');
          if (list) {
            const note = `[Files made above (URLs for tool use only, do not paste in replies): ${list}]`;
            content = content ? `${content}\n${note}` : note;
          }
        }
        if (m.role === 'assistant') {
          const images = generatedImagesOf(m.metadata);
          if (images.length) {
            const note = generatedImagesHistoryNote(images);
            content = content ? `${content}\n${note}` : note;
          }
          // The plan as this reply left it, so a later turn can resume the
          // task after a checkpoint rather than start it over.
          const plan = storedPlanOf(m.metadata);
          if (plan) {
            const note = planHistoryNote(plan);
            content = content ? `${content}\n${note}` : note;
          }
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
    // Always: deletes and other alwaysConfirm actions show a card even with
    // "confirm before sending" off, and the model must never confirm in prose
    // or try to re-run an approved action.
    promptParts.push(CONFIRM_BEFORE_SEND_POLICY);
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
      // A pick of a picture Maestro made names its Library item for the model.
      userMessage: withGeneratedImagePicks(message, knownImages),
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
      /**
       * Gate-card flags, kept so a reloaded card reads as it did live. Display
       * only: the approval path re-derives the policy and never trusts these.
       */
      alwaysConfirm?: boolean;
      tainted?: boolean;
      approval?: 'typed-yes' | 'web-only';
    } | null = null;
    // Every web source of the turn, each URL once, with the citation number
    // the reply cites it by (numbers continue across web_search calls).
    let maestroWeb: MaestroWebSource[] | null = null;
    // References accumulate across tool calls (unlike media/questions, where a
    // later result replaces an earlier one): asking about two things in one
    // turn must leave every named entity clickable.
    let maestroRefs: EntityReference[] = [];
    // Post writes accumulate too, in order: the card a compose drew, then any
    // later write to that post in the same turn (see post-results.ts).
    const maestroPostResults: MaestroPostResult[] = [];
    // generate_image results, in order, so the pictures survive a reload.
    const maestroGeneratedImages: MaestroGeneratedImage[] = [];
    // generate_images results, one entry per call, in order.
    const maestroGeneratedImageBatches: MaestroGeneratedImageBatch[] = [];
    // export_file and show_chart results, in order, so the download card and
    // the chart survive a reload (see maestro-artifacts.ts).
    const maestroFiles: MaestroFile[] = [];
    const maestroCharts: MaestroChart[] = [];
    // The last update_plan snapshot of the turn: every call sends the whole
    // plan, so the last one is the plan as the turn left it.
    let maestroPlan: MaestroPlan | null = null;
    // Every tool call of the turn, in order, by the id the live events carry,
    // and how far into the reply text each one started (characters streamed
    // so far; mapped onto the stored text at save, see tool-text-offsets.ts).
    const maestroToolCalls: { id: string; tool: string; isError?: true }[] = [];
    const liveToolTextOffsets: Record<string, number> = {};
    // Where this turn sent the user, if anywhere. Unlike refs this does NOT
    // accumulate: two navigations in one turn leave the user at the second,
    // so recording the first would point the record at a page they passed
    // through rather than the one they are on.
    let maestroNavigated: { destination: string; reason?: string } | null =
      null;
    // Queued messages the model took mid-turn, in order; stored so a reload
    // shows them where they landed.
    const maestroInjectedMessages: MaestroInjectedMessage[] = [];
    // Taken off the queue by the runtime but never shown to the model; they
    // go back to the client ahead of whatever is still in Redis.
    let unconsumedQueue: QueuedUserMessage[] = [];
    // The turn id the queue was opened under, while it is open. Cleared by
    // `closeQueue`, so the queue is handed back exactly once.
    let queueTurnId: string | null = null;
    /**
     * End the queue: everything still waiting, removed from Redis and the
     * turn marker cleared in one step. Idempotent — the `finally` calls it
     * again for a turn that ended any other way.
     */
    const closeQueue = async (): Promise<QueuedUserMessage[]> => {
      const openId = queueTurnId;
      const fromRuntime = unconsumedQueue;
      queueTurnId = null;
      unconsumedQueue = [];
      if (!openId || !this.messageQueue) return fromRuntime;
      const left = await this.messageQueue.finish(conversationId, openId);
      return [...fromRuntime, ...left];
    };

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

      // Open the turn's message queue (web only: the bridges do not queue).
      // Redis down leaves it closed and the turn runs exactly as before.
      if (
        this.messageQueue &&
        messageQueueEnabled() &&
        !params.sourceChannel &&
        (await this.messageQueue.open(conversationId, turnId))
      ) {
        const queue = this.messageQueue;
        const openId = turnId;
        queueTurnId = openId;
        // Each queued message is judged before it can reach the model: one
        // about the work in progress is steered into this turn, an unrelated
        // one stays queued and runs as its own turn (queued-message-triage.ts).
        // No classifier (a hand-built service) sets everything aside — the
        // fail-safe, never a dropped message.
        const classifier: QueueClassifier = this.queueTriage ?? {
          classify: () => Promise.resolve('separate'),
        };
        input.queue = createSteeringQueue({
          request: message,
          classifier,
          peek: () => queue.peek(conversationId, openId),
          takeItems: (items) => queue.takeItems(conversationId, openId, items),
          // A question card ends the turn; nothing is taken after one.
          paused: () => Boolean(maestroQuestion) || queueTurnId !== openId,
        });
      }

      yield { event: 'message_start', data: { messageId: turnId } };

      // Merged with the progress a running tool streams (generate_images);
      // runtime-agnostic, so it works for both runtimes.
      for await (const ev of withToolProgress(runtime.run(input), ctx)) {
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
          case 'tool_call': {
            // Send the text held back for a possible follow-ups marker, so
            // the call's offset is exactly the text on screen before it.
            if (markerIdx === -1) {
              const end = flushEnd(raw, emittedLen, FOLLOWUPS_MARKER);
              if (end > emittedLen) {
                yield {
                  event: 'message_stream',
                  data: { token: raw.slice(emittedLen, end) },
                };
                emittedLen = end;
              }
            }
            liveToolTextOffsets[ev.id] = emittedLen;
            maestroToolCalls.push({ id: ev.id, tool: ev.name });
            yield {
              event: 'tool_executing',
              data: {
                id: ev.id,
                tool: ev.name,
                input: ev.input,
                textOffset: emittedLen,
              },
            };
            break;
          }
          case 'tool_result': {
            const data = this.parseToolPayload(ev.output);
            // Stored cards name the call that drew them, so a reload can put
            // each one where it happened in the text.
            const toolCallId = ev.id ? { toolCallId: ev.id } : {};
            if (ev.isError) {
              const call = maestroToolCalls.find((c) => c.id === ev.id);
              if (call) call.isError = true;
            }
            // Outside the chain below: a post write is also a refs payload.
            const postResult = postResultOf(ev.name, data);
            if (postResult) {
              maestroPostResults.push({ ...postResult, ...toolCallId });
            }
            const generated = generatedImageOf(ev.name, data);
            if (generated) {
              maestroGeneratedImages.push({ ...generated, ...toolCallId });
            }
            const batch = generatedImageBatchOf(ev.name, data);
            if (batch) {
              maestroGeneratedImageBatches.push({ ...batch, ...toolCallId });
            }
            const plan = maestroPlanOf(ev.name, data);
            if (plan) maestroPlan = plan;
            const file = maestroFileOf(ev.name, data);
            if (file) maestroFiles.push(file);
            const chart = maestroChartOf(ev.name, data);
            if (chart) maestroCharts.push(chart);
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
                ...(typeof data.alwaysConfirm === 'boolean'
                  ? { alwaysConfirm: data.alwaysConfirm }
                  : {}),
                ...(typeof data.tainted === 'boolean'
                  ? { tainted: data.tainted }
                  : {}),
                ...(data.approval === 'typed-yes' ||
                data.approval === 'web-only'
                  ? { approval: data.approval }
                  : {}),
              };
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
                maestroWeb = mergeWebSources(maestroWeb ?? [], data.results);
              }
            }
            yield {
              event: 'tool_result',
              data: {
                id: ev.id,
                tool: ev.name,
                output: ev.output,
                isError: ev.isError,
              },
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
          case 'error': {
            const queue = await closeQueue();
            yield {
              event: 'error',
              data: {
                message: ev.message,
                ...(input.queue ? { queue } : {}),
              },
            };
            return;
          }
          case 'queued_message_taken': {
            const taken = { id: ev.id, text: ev.text, at: ev.at };
            maestroInjectedMessages.push(taken);
            yield { event: 'queued_message_taken', data: taken };
            break;
          }
          case 'queued_messages_unconsumed':
            unconsumedQueue = [...unconsumedQueue, ...ev.items];
            break;
          // The model stopped with its plan unfinished and was sent back to
          // finish it (plan-continuation.ts). What it wrote so far was not
          // its last word: a follow-ups line in it was premature (it was
          // held back, never shown), and what comes next is a new paragraph.
          case 'continuation':
            if (markerIdx !== -1) {
              raw = raw.slice(0, markerIdx);
              markerIdx = -1;
              emittedLen = Math.min(emittedLen, raw.length);
            }
            if (raw.trim() && !raw.endsWith('\n\n')) raw += '\n\n';
            partialText = raw;
            break;
          // A running tool's progress, passed on as it is; not stored (the
          // tool's final result is).
          case 'tool_progress':
            yield { event: 'tool_progress', data: ev.data };
            break;
        }
      }

      // The model is done reading: nothing queued from here on can reach
      // it, so the queue closes now rather than after the save below, and a
      // message typed meanwhile is refused (NO_ACTIVE_TURN) and sent normally.
      const leftoverQueue = await closeQueue();

      // Flush any held-back display text when no marker was ever seen.
      if (markerIdx === -1 && raw.length > emittedLen) {
        yield {
          event: 'message_stream',
          data: { token: raw.slice(emittedLen) },
        };
      }

      const shownText = markerIdx === -1 ? raw : raw.slice(0, markerIdx);
      const displayText = shownText.trim();
      const hasToolCalls = maestroToolCalls.length > 0;
      // None while the turn waits on the user (a question card or a pick
      // grid): the card is the next step, and a small model writes the line
      // there anyway.
      const followups =
        markerIdx === -1 || ctx.turn?.awaitingUser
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
      const hasPostResults = maestroPostResults.length > 0;
      const hasGeneratedImages =
        maestroGeneratedImages.length > 0 ||
        maestroGeneratedImageBatches.length > 0;
      const hasInjected = maestroInjectedMessages.length > 0;
      const hasArtifacts = maestroFiles.length > 0 || maestroCharts.length > 0;
      const metadata =
        maestroMedia ||
        maestroQuestion ||
        maestroWeb ||
        hasRefs ||
        hasPostResults ||
        hasGeneratedImages ||
        hasArtifacts ||
        maestroNavigated ||
        hasInjected ||
        maestroPlan ||
        hasToolCalls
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
              // The post card, which is drawn from the tool result alone.
              ...(hasPostResults ? { maestroPostResults } : {}),
              // The generated picture is drawn from the tool result alone too.
              ...(maestroGeneratedImages.length
                ? { maestroGeneratedImages }
                : {}),
              ...(maestroGeneratedImageBatches.length
                ? { maestroGeneratedImageBatches }
                : {}),
              // The download card and the chart, drawn from the result alone.
              ...(maestroFiles.length ? { maestroFiles } : {}),
              ...(maestroCharts.length ? { maestroCharts } : {}),
              // What the user added mid-turn: on reload it shows where the
              // model picked it up, and later turns replay it (history).
              ...(hasInjected ? { maestroInjectedMessages } : {}),
              // The checklist as the turn left it; later turns replay it.
              ...(maestroPlan ? { maestroPlan } : {}),
              // Where each call sat in the text, so a reload interleaves
              // text, tools and cards as they happened live.
              ...(hasToolCalls
                ? {
                    maestroToolCalls,
                    maestroToolTextOffsets: storedToolTextOffsets(
                      liveToolTextOffsets,
                      shownText,
                    ),
                  }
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
        hasPostResults ||
        hasGeneratedImages ||
        hasArtifacts ||
        // A checkpoint may end on the plan card alone.
        maestroPlan ||
        // The user's own words must survive even a reply with nothing else.
        hasInjected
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
      yield { event: 'done', data: { usage, budget, queue: leftoverQueue } };
    } catch (err) {
      if (signal.aborted) return;
      this.logger.error(`streamMessage failed: ${err}`);
      const hadQueue = Boolean(input.queue);
      const queue = await closeQueue().catch(() => []);
      yield {
        event: 'error',
        data: {
          message: err instanceof Error ? err.message : 'Maestro failed',
          ...(hadQueue ? { queue } : {}),
        },
      };
    } finally {
      // A stopped turn (or one that died without reaching the paths above)
      // still closes its queue, so nothing waits in Redis for a turn that is
      // gone. Nothing can be sent back here — the client stopped reading —
      // and it does not need to be: it kept its own copies.
      try {
        await closeQueue();
      } catch (err) {
        this.logger.error(`failed to close message queue: ${err}`);
      }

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
          if (rescued || maestroInjectedMessages.length > 0) {
            await this.conversations.updateMessage(openRowId, {
              content: rescued || null,
              metadata: {
                // What the user added before the Stop is theirs to keep.
                ...(maestroInjectedMessages.length
                  ? { maestroInjectedMessages }
                  : {}),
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
