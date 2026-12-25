import type { WorkspaceRole } from '../workspace-members/role-capabilities';
import type { ToolDefinitionPolicy } from './tools/tool-policy';
import type { MaestroPlan } from './tools/plan.tools';

/**
 * Shared types for the Maestro agent module.
 *
 * The `AgentRuntime` port + `AgentEvent` union are intentionally
 * surface-agnostic: the Claude Agent SDK is ONE adapter behind this boundary; a
 * Messages-API adapter (or any other) could implement the same contract without
 * touching the controller, service, tools, or persistence.
 */

/** Per-request tenant context threaded into every tool handler. Never global. */
export interface ToolContext {
  userId: string;
  workspaceId: string;
  /**
   * The caller's role in this workspace, resolved once at turn start by the
   * same check the REST routes use. Tools that apply ownership rules (e.g. a
   * Member may only remove their own post) read it from here.
   */
  role?: WorkspaceRole | 'SUPER_ADMIN';
  /** The caller's email, for tester allowlists (launch gates). */
  email?: string;
  /** Where the turn came from: the web app or a chat bridge. */
  surface?: 'web' | 'telegram' | 'whatsapp';
  /**
   * Set ONLY by the approval path (MaestroService.resolveApproval) when the
   * user approved the confirm card for exactly this action. The model can
   * never set it: ctx is built on the server, args are the model's.
   */
  approved?: boolean;
  /**
   * Per-turn state shared by every tool call of the turn. `tainted` flips
   * once a tool returns content written outside the workspace.
   */
  turn?: {
    tainted: boolean;
    /**
     * ISO time the turn started. A reply sent without a card treats a
     * teammate's reply after it as "they replied first" (the composer's
     * `typingStartedAt`).
     */
    startedAt?: string;
    /**
     * The citation number of every web source this turn's web_search calls
     * returned, by URL: 1-based, continued across calls, and stable (a URL
     * found twice keeps its first number). See web.tools.ts.
     */
    webCitations?: Map<string, number>;
    /**
     * The last update_plan snapshot drawn THIS turn. With `awaitingUser` and
     * `lastToolFailed`, what decides whether a turn that stops with work left
     * in its plan is sent back to finish (services/plan-continuation.ts).
     * Recorded by runTool on both runtimes.
     */
    plan?: MaestroPlan;
    /** A question card or a pick-one picture grid: the turn waits on the user. */
    awaitingUser?: boolean;
    /** A pick-one picture grid was shown this turn (a checkpoint). */
    pickShown?: boolean;
    /**
     * The plan the previous reply left, when it had one. Read only by
     * generate_image's one-picture rule (isTaskOpen), which the model can
     * step past with `standalone` when the user moved on; never a reason
     * to nudge, refuse other tools or make pictures pickable.
     */
    priorPlan?: MaestroPlan;
    /** The turn's latest tool call threw or returned `ok: false`. */
    lastToolFailed?: boolean;
  };
  /**
   * Streams a running tool's progress to the client as a `tool_progress`
   * SSE event (see runtime/tool-progress.ts). Present only on a live web
   * turn: absent on the approval path and ignored on the bridges, so a tool
   * must work without it (call it as `ctx.emitProgress?.(...)`). After the
   * turn has ended it does nothing.
   */
  emitProgress?: (data: ToolProgressData) => void;
}

/** What a tool streams while it runs: its name plus its own payload. */
export interface ToolProgressData {
  tool: string;
  [key: string]: unknown;
}

/**
 * A surface-agnostic tool definition. The runtime adapter wraps each one as the
 * concrete SDK tool. `inputSchema` is a Zod raw shape (`{}` for param-less
 * tools); typed loosely here to avoid a hard Zod dependency in Phase 1.
 */
export interface AgentToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<unknown>;
  /**
   * How the tool is governed (risk tier, role, plan/launch gates). New tools
   * declare it here; older ones are classified in TOOL_POLICY
   * (capability-gate.ts). A tool with neither is refused.
   */
  policy?: ToolDefinitionPolicy;
}

/** One prior conversation turn, replayed from our DB (stateless persistence). */
export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * What an attachment is, for the model and for the chat bubble.
 *
 * - `image` / `pdf`: the model SEES it -- the runtime fetches `url` and sends
 *   it as an image/document content block. The web app only ever sends these
 *   two (`MAESTRO_ATTACHMENT_KINDS`).
 * - `video` / `audio` / `file`: stored, never sent as a content block (Claude
 *   cannot watch a video or play audio, and a docx is not a document block).
 *   The runtime adds a line naming the file and its URL instead, so Maestro
 *   can still import it to the Library or put it in a post. Arrive from the
 *   WhatsApp agent bridge (a video, an audio file, a docx/xlsx/txt, a
 *   sticker, or an image/PDF over the image/PDF cap).
 */
export type MaestroStoredAttachmentKind =
  | 'image'
  | 'pdf'
  | 'video'
  | 'audio'
  | 'file';

/**
 * A file the user attached to a turn. Stored in Cloudflare R2; for `image` /
 * `pdf` the runtime fetches `url` and base64-encodes it into a content block
 * at send time (the SDK's documented image/PDF path). Persisted in the user
 * message's metadata (`maestroAttachments`) so the chat bubble can re-render
 * it on reload.
 */
export interface MaestroAttachment {
  /** Public R2 URL of the uploaded file. */
  url: string;
  /** MIME type, e.g. "image/png" or "application/pdf". */
  mediaType: string;
  kind: MaestroStoredAttachmentKind;
  /** Original filename (shown in the chip). */
  name: string;
  /** Size in bytes. */
  size: number;
}

/**
 * A voice note that became the turn's text (WhatsApp agent bridge). Stored in
 * the user message's metadata as `maestroVoiceNote`, next to `maestroSource`;
 * the message content is the transcript. Not an attachment: the model gets
 * the words, never the audio.
 */
export interface MaestroVoiceNote {
  /** Public R2 URL of the recording, or null when storing it failed. */
  url: string | null;
  mediaType: string;
  size: number;
  /** What the speech service measured, when it said. */
  durationSeconds: number | null;
  language: string | null;
}

/** Normalized event stream the orchestrator consumes — independent of the SDK. */
export type AgentEvent =
  | { type: 'thinking_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result';
      id: string;
      name: string;
      /**
       * Anthropic tool_result content blocks — `[{ type: 'text', text }]`.
       *
       * Typed, not `unknown`: the consumer reads the payload back out of the
       * text block to find references, media, question cards and web results.
       * A runtime that yields a bare string instead loses all four silently,
       * which is exactly what happened before this was pinned down.
       */
      output: ToolResultContent;
      isError: boolean;
    }
  | {
      /**
       * Spend so far, reported as the turn runs rather than at the end of it.
       *
       * A turn only reports its total when it finishes, so a turn the user
       * STOPS mid-flight would otherwise look free — the tokens are spent at
       * the provider either way. Emitting the running total as each assistant
       * message lands means the service always holds a real figure to charge,
       * never an estimate.
       *
       * Cumulative for the turn, not a delta: a consumer assigns it rather
       * than adding it up, so a duplicate or a missed event cannot drift the
       * total.
       */
      type: 'usage';
      usage: { inputTokens: number; outputTokens: number; costUsd: number };
    }
  | {
      type: 'done';
      usage: { inputTokens: number; outputTokens: number; costUsd: number };
    }
  | { type: 'error'; message: string }
  /** A running tool's progress (ToolContext.emitProgress), merged in by the service. */
  | { type: 'tool_progress'; data: ToolProgressData }
  /**
   * A message the user queued while the turn ran has reached the model,
   * mid-turn (see `AgentRunInput.queue`). `at` is the 0-based index of the
   * last tool call before it, counted over this turn's `tool_call` events.
   */
  | { type: 'queued_message_taken'; id: string; text: string; at: number }
  /**
   * Queued messages the runtime took off the queue but the model never saw
   * (the Agent SDK held them and the turn ended first). Emitted at most once,
   * before the runtime's last event, so the service can hand them back.
   */
  | { type: 'queued_messages_unconsumed'; items: QueuedUserMessage[] }
  /**
   * The model stopped with its plan unfinished and was sent back, once, to
   * finish it (services/plan-continuation.ts). The text it wrote before this
   * was not its last word: a `__FOLLOWUPS__` line in it is dropped, and what
   * follows is a new paragraph of the same reply. The nudge itself is never
   * shown or stored.
   */
  | { type: 'continuation' };

/** A message the user typed while a turn was running (the mid-turn queue). */
export interface QueuedUserMessage {
  /** Client-made id, so the client can match it to its own queue. */
  id: string;
  text: string;
}

/**
 * The turn's view of its message queue. Present only on a web turn whose
 * queue is open; the runtimes pick up from it at a tool boundary.
 */
export interface TurnMessageQueue {
  /**
   * Takes the queued messages that belong in THIS turn — the ones the triage
   * judged to steer the work in progress (a correction, an added detail, a
   * cancel) — in order, off the queue. An unrelated new request is left
   * queued: it comes back in `done.queue` and runs as its own turn. Never
   * throws: an unreachable store reads as an empty queue.
   */
  take(): Promise<QueuedUserMessage[]>;
}

/** A tool result as Anthropic models it: a list of content blocks. */
export type ToolResultContent = { type: 'text'; text: string }[];

/** Input to a single agent run (one user turn). */
export interface AgentRunInput {
  ctx: ToolContext;
  /** Static product knowledge / behavior. History is added by the adapter. */
  systemPrompt: string | string[];
  /** Prior turns, replayed from our DB. */
  history: ConversationTurn[];
  /** The new user message (the actual prompt). */
  userMessage: string;
  /** Files attached to this turn. When present, the adapter switches to the
   *  SDK's streaming-input mode and sends them as image/document blocks. */
  attachments?: MaestroAttachment[];
  /** Tools available this turn (bound to ctx by the adapter). */
  tools: AgentToolDefinition[];
  model: string;
  maxTurns?: number;
  /** Subprocess env (carries the resolved auth: API key vs Max subscription). */
  env?: Record<string, string | undefined>;
  abortController?: AbortController;
  /**
   * Messages the user queues while this turn runs, picked up after a round
   * of tool results and before the next model call. Absent on the bridges
   * and whenever the queue could not be opened: the turn then runs exactly as
   * it did before the queue existed.
   */
  queue?: TurnMessageQueue;
}

/** The runtime port. Agent SDK is one adapter; others can implement this. */
export interface AgentRuntime {
  run(input: AgentRunInput): AsyncIterable<AgentEvent>;
}
