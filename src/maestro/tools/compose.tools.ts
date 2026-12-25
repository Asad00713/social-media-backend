import { HttpException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ApprovalPolicyService } from '../../posts/composer/services/approval-policy.service';
import type { ComposerSchedulingService } from '../../posts/composer/services/composer-scheduling.service';
import type {
  DraftApprovalService,
  DraftApprovalView,
} from '../../posts/composer/services/draft-approval.service';
import type { DraftStoreService } from '../../posts/composer/services/draft-store.service';
import type { PublishOrchestratorService } from '../../posts/composer/services/publish-orchestrator.service';
import type { ScheduleDraftDto } from '../../posts/composer/dto/schedule-draft.dto';
import type { PublishDraftDto } from '../../posts/composer/dto/publish-draft.dto';
import type { SaveDraftDto } from '../../posts/composer/dto/save-draft.dto';
import type {
  BaseContent,
  ChannelTarget,
  Draft,
  DraftMediaItem,
  ScheduleConfig,
} from '../../posts/composer/types/draft.types';
import {
  prepareComposerSend,
  withActiveFormatOnly,
} from '../../posts/composer/send-prep';
import type { RecurrenceRule } from '../../posts/lib/recurrence';
import type { PostService } from '../../posts/services/post.service';
import type { PostDraftsService } from '../../posts/services/post-drafts.service';
import type { ChannelService } from '../../channels/services/channel.service';
import type { MediaItemService } from '../../media-library/services/media-item.service';
import type { LibraryIngestService } from '../../media-library/services/library-ingest.service';
import type { TemplateService } from '../../media-library/services/template.service';
import type { TemplateContent } from '../../drizzle/schema/media-library.schema';
import type { SupportedPlatform } from '../../drizzle/schema/channels.schema';
import type { QueueSlotsService } from '../../planner/services/queue-slots.service';
import type { BestTimesService } from '../../planner/services/best-times.service';
import type { WorkspaceService } from '../../workspace/workspace.service';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ConfirmText, ToolPolicy } from './tool-policy';
import { REFERENCE_USAGE_HINT, withReferences } from './references';
import { postReference, type PostRow } from './post.tools';
import {
  buildPerPlatform,
  libraryItemToDraftMedia,
  templateMedia,
  type PerChannelInput,
  type PollInput,
} from './compose-body';
import { WHEN_FORMAT_HINT, localLabel, parseWhen } from './compose-when';

/**
 * Maestro composes and manages posts EXACTLY the way the web composer and
 * the Planner do — through their own services, never a lookalike path:
 *
 *  - `compose_post` builds the composer's draft body (base, per-platform
 *    entries, channels) and then, by `when`:
 *      draft          → DraftStoreService.upsert (the composer's Save draft),
 *                       through withActiveFormatOnly as the composer saves;
 *      a time / queue → prepareComposerSend → ComposerSchedulingService
 *                       .schedule (POST /composer/.../schedule);
 *      now            → prepareComposerSend → PublishOrchestratorService
 *                       .publishInline (POST /composer/.../publish).
 *    A post the workspace needs approved goes to "Send for approval"
 *    instead (save, then DraftApprovalService.setRequired), as the
 *    composer's header does (`approvalGate`, `useDraftApproval.request`).
 *  - `manage_post` is the Planner's post menu: PostService.updatePost for
 *    schedule / reschedule / unschedule (PUT /posts/:id), deletePost,
 *    publishPost for a retry, PostDraftsService.duplicate / setReady.
 *  - `get_posting_slots` reads the composer's queue and best times.
 *
 * Saving is R1 (no card). Anything that sends — schedule, publish, retry —
 * is R2 behind a server-built card; delete always asks, and only in the app.
 */

/** Everything the compose tools close over. */
export interface ComposeToolDeps {
  drafts: Pick<DraftStoreService, 'upsert' | 'findById'>;
  scheduling: Pick<ComposerSchedulingService, 'schedule' | 'cancel'>;
  publisher: Pick<PublishOrchestratorService, 'publishInline'>;
  approvals: Pick<
    DraftApprovalService,
    'get' | 'setRequired' | 'notifySentBack'
  >;
  approvalPolicy: Pick<ApprovalPolicyService, 'forAuthor'>;
  posts: Pick<
    PostService,
    'getPost' | 'updatePost' | 'deletePost' | 'publishPost'
  >;
  postDrafts: Pick<PostDraftsService, 'duplicate' | 'setReady'>;
  channels: Pick<ChannelService, 'getWorkspaceChannels'>;
  library: Pick<MediaItemService, 'findOne'>;
  ingest: Pick<LibraryIngestService, 'ingestRemoteUrl'>;
  templates: Pick<TemplateService, 'findOne'>;
  queue: Pick<QueueSlotsService, 'get'>;
  bestTimes: Pick<BestTimesService, 'getForWorkspace'>;
  workspaces: Pick<WorkspaceService, 'findDetail'>;
}

// ─── shared ────────────────────────────────────────────────────────────────

type Failure = { kind: 'post'; ok: false; message: string };

function fail(message: string): Failure {
  return { kind: 'post', ok: false, message };
}

/** A refusal the confirm step and the handler both raise. */
class ComposeRefusal extends Error {}

function refuse(message: string): never {
  throw new ComposeRefusal(message);
}

/** What a service refusal says, or null for an unexpected throw. */
function refusalMessage(err: unknown): string | null {
  if (err instanceof ComposeRefusal) return err.message;
  if (err instanceof HttpException) return err.message;
  return null;
}

function excerpt(text: string, n = 120): string {
  const s = text.trim().replace(/\s+/g, ' ');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The workspace's zone; UTC when unreadable (the card then says "UTC"). */
async function workspaceTimeZone(
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<string> {
  try {
    const ws = (await deps.workspaces.findDetail(ctx.workspaceId)) as {
      timezone?: unknown;
    };
    const tz = typeof ws?.timezone === 'string' ? ws.timezone.trim() : '';
    if (!tz) return 'UTC';
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

/** One of the workspace's channels, as a card and a result name it. */
interface PickedChannel {
  id: string;
  platform: SupportedPlatform;
  name: string;
  username: string | null;
  avatarUrl: string | null;
}

type WorkspaceChannel = Awaited<
  ReturnType<ChannelService['getWorkspaceChannels']>
>[number];

function nameOf(ch: WorkspaceChannel): string {
  return ch.displayName || ch.accountName || ch.platform;
}

/**
 * The channels, checked the way the composer checks them: every id must be
 * one of THIS workspace's channels (another tenant's id is "not found"), a
 * connected tool is never a post target, and a post that SENDS needs each
 * channel connected and unlocked. A draft may keep a channel that needs
 * reconnecting, as the composer's Save does.
 */
async function pickChannels(
  ids: string[],
  sends: boolean,
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<PickedChannel[]> {
  if (ids.length === 0) refuse('Pick at least one channel to post to.');
  if (ids.some((id) => !/^[1-9]\d*$/.test(id))) {
    refuse(
      'Channel ids are numbers — call list_channels and pass the ids it returns, not platform names.',
    );
  }
  const live = await deps.channels.getWorkspaceChannels(ctx.workspaceId);
  const byId = new Map(live.map((ch) => [String(ch.id), ch]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    refuse(
      `Channel ${missing.join(', ')} was not found in this workspace. Call list_channels for the right ids.`,
    );
  }
  const picked = ids.map((id) => byId.get(id)!);
  const tools = picked.filter((ch) => ch.category === 'integration');
  if (tools.length > 0) {
    refuse(
      `${tools.map(nameOf).join(', ')} is a connected tool, not a social channel — a post cannot go to it.`,
    );
  }
  if (sends) {
    const off = picked.filter((ch) => ch.connectionStatus !== 'connected');
    if (off.length > 0) {
      refuse(
        `${off.map(nameOf).join(', ')} needs to be reconnected before it can post.`,
      );
    }
    const locked = picked.filter((ch) => ch.isActive === false);
    if (locked.length > 0) {
      refuse(
        `${locked.map(nameOf).join(', ')} is locked by the current plan. Upgrade or free up a channel slot to use it.`,
      );
    }
  }
  return picked.map((ch) => ({
    id: String(ch.id),
    platform: ch.platform as SupportedPlatform,
    name: nameOf(ch),
    username: ch.username ?? null,
    avatarUrl: ch.profilePictureUrl ?? null,
  }));
}

function channelNames(channels: PickedChannel[]): string {
  return channels.map((c) => `${c.name} (${c.platform})`).join(', ');
}

/** The reference chip for a post, or none when it cannot be read back. */
async function referenceFor(
  deps: ComposeToolDeps,
  ctx: ToolContext,
  postId: string,
) {
  try {
    const row = await deps.posts.getPost(postId, ctx.workspaceId);
    return [postReference(row)];
  } catch {
    return [];
  }
}

// ─── compose_post ──────────────────────────────────────────────────────────

/** What a compose call does once it runs. */
type Intent = 'draft' | 'now' | 'schedule';

/** The stored post a compose call edits, read once. */
interface StoredPost {
  draft: Draft;
  row: PostRow;
}

/** Everything a compose call decides before it writes — shared by card and run. */
interface ComposePlan {
  draftId: string;
  stored: StoredPost | null;
  template: TemplateContent | null;
  channels: PickedChannel[];
  timeZone: string;
  intent: Intent;
  /** The (earliest) instant, for a schedule. */
  at: Date | null;
  /** Each channel's own instant, for "a time per channel". */
  channelTimes: Map<string, Date> | null;
  repeat: RecurrenceRule | null;
  text: string;
  mediaCount: number;
}

/** Sending statuses a compose call may not rewrite. */
const SETTLED = new Set([
  'published',
  'publishing',
  'partially_published',
  'partial_success',
]);

/** Whether these args SEND (schedule, queue or publish): the R2 calls. */
export function composeSends(args: Record<string, unknown>): boolean {
  const when = str(args.when)?.toLowerCase();
  const perChannel =
    Array.isArray(args.channelTimes) && args.channelTimes.length > 0;
  return perChannel || (when !== undefined && when !== 'draft');
}

async function loadStored(
  draftId: string,
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<StoredPost> {
  try {
    const [draft, row] = await Promise.all([
      deps.drafts.findById(ctx.workspaceId, draftId),
      deps.posts.getPost(draftId, ctx.workspaceId),
    ]);
    return { draft, row };
  } catch {
    return refuse(
      `Post ${draftId} was not found in this workspace. Call list_posts for the right id.`,
    );
  }
}

async function loadTemplate(
  templateId: string,
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<{ content: TemplateContent; platforms: string[] }> {
  try {
    const t = await deps.templates.findOne(ctx.workspaceId, templateId);
    return {
      content: t.content,
      platforms: Array.isArray(t.platforms) ? t.platforms : [],
    };
  } catch {
    return refuse(
      `Template ${templateId} was not found in this workspace. Call search_library for the right id.`,
    );
  }
}

/**
 * A template's networks, each mapped to the workspace's first channel of
 * that network that can publish — the composer's `templateChannels`.
 */
async function templateChannelIds(
  platforms: string[],
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<string[]> {
  if (platforms.length === 0) return [];
  const live = await deps.channels.getWorkspaceChannels(ctx.workspaceId);
  const out: string[] = [];
  for (const platform of new Set(platforms)) {
    const candidates = live.filter(
      (c) => c.platform === platform && c.category !== 'integration',
    );
    const ch =
      candidates.find(
        (c) => c.connectionStatus === 'connected' && c.isActive !== false,
      ) ?? candidates[0];
    if (ch) out.push(String(ch.id));
  }
  return out;
}

function storedTime(stored: StoredPost | null): Date | null {
  const at = stored?.row.scheduledAt;
  if (!at) return null;
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? null : d;
}

function future(at: Date, timeZone: string, now: Date): Date {
  if (at.getTime() <= now.getTime()) {
    refuse(
      `${localLabel(at.toISOString(), timeZone)} (${timeZone}) has already passed. Pick a time in the future.`,
    );
  }
  return at;
}

function readTime(raw: string, timeZone: string, now: Date): Date {
  const at = parseWhen(raw, timeZone, now);
  if (!at) refuse(`I couldn't read "${raw}" as a time. ${WHEN_FORMAT_HINT}`);
  return future(at, timeZone, now);
}

async function nextQueueSlot(
  channelIds: string[],
  excludePostId: string | undefined,
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<Date> {
  const q = await deps.queue.get(ctx.workspaceId, ctx.userId, {
    channelIds,
    ...(excludePostId ? { excludePostId } : {}),
  });
  if (!q.nextFree) {
    refuse(
      'Your queue has no free slot for these channels. Pick a time, or add queue times in Planner settings.',
    );
  }
  return new Date(q.nextFree);
}

/**
 * The pin keys (ConfirmText.pin): the instant(s) a card named, set only by
 * the server. On the approved run they replace the call's own `when` /
 * `channelTimes`, so approving later cannot move a relative time
 * ("tomorrow 09:00", "the next queue slot"). The gate strips them from any
 * call it has not released, on every policy branch (R1 included).
 */
const PINNED_WHEN = 'pinnedWhen';
const PINNED_CHANNEL_TIMES = 'pinnedChannelTimes';
const COMPOSE_PIN_KEYS = [PINNED_WHEN, PINNED_CHANNEL_TIMES] as const;
const MANAGE_PIN_KEYS = [PINNED_WHEN] as const;
const PINNED_HINT = 'Set by the server — do not pass.';

/** The call's args, with the card's pinned instants in place of its words. */
function withPinnedTimes(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args };
  delete out[PINNED_WHEN];
  delete out[PINNED_CHANNEL_TIMES];
  if (ctx.approved !== true) return out;
  const times = args[PINNED_CHANNEL_TIMES];
  const at = args[PINNED_WHEN];
  if (Array.isArray(times) && times.length > 0) out.channelTimes = times;
  else if (typeof at === 'string' && at) out.when = at;
  return out;
}

const LITERAL_NEWLINE = /\\r\\n|\\n/g;

/**
 * Text whose line breaks came as the two characters "\n". A small model
 * sometimes escapes them twice (live: "…makes.\n\n#ChocolateCake"), and they
 * would be posted as written. Left alone when it has a real line break too:
 * then the characters are meant.
 */
function realNewlines(v: unknown): unknown {
  return typeof v === 'string' && !v.includes('\n')
    ? v.replace(LITERAL_NEWLINE, '\n')
    : v;
}

/** The compose arguments with real line breaks in everything that is posted. */
export function withRealNewlines(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...args };
  if ('text' in out) out.text = realNewlines(out.text);
  if ('firstComment' in out) out.firstComment = realNewlines(out.firstComment);
  if (Array.isArray(out.thread)) out.thread = out.thread.map(realNewlines);
  if (Array.isArray(out.perChannel)) {
    out.perChannel = (out.perChannel as unknown[]).map((p) =>
      isRecord(p) && 'text' in p ? { ...p, text: realNewlines(p.text) } : p,
    );
  }
  return out;
}

/** Read and check one compose call — the card's text and the run share it. */
async function planCompose(
  rawArgs: Record<string, unknown>,
  deps: ComposeToolDeps,
  ctx: ToolContext,
  now: Date = new Date(),
): Promise<ComposePlan> {
  const args = withPinnedTimes(rawArgs, ctx);
  const givenId = str(args.draftId);
  if (givenId && !UUID_RE.test(givenId)) {
    refuse('draftId must be the id of an existing post (a UUID).');
  }
  const stored = givenId ? await loadStored(givenId, deps, ctx) : null;
  if (stored && SETTLED.has(String(stored.row.status))) {
    refuse(
      'This post has already gone out, so it cannot be edited. Use manage_post with action "duplicate" to start a copy.',
    );
  }

  const templateId = str(args.templateId);
  const template = templateId
    ? await loadTemplate(templateId, deps, ctx)
    : null;

  const when = str(args.when)?.toLowerCase();
  const perChannelRaw = Array.isArray(args.channelTimes)
    ? (args.channelTimes as unknown[]).filter(isRecord)
    : [];
  const sends = composeSends(args);

  let ids = [...new Set(stringList(args.channelIds))];
  if (ids.length === 0 && stored) {
    ids = [...new Set(stored.draft.channels.map((c) => String(c.channelId)))];
  }
  if (ids.length === 0 && perChannelRaw.length > 0) {
    ids = [
      ...new Set(
        perChannelRaw.map((c) =>
          typeof c.channelId === 'string' ? c.channelId : '',
        ),
      ),
    ];
  }
  if (ids.length === 0 && template) {
    ids = await templateChannelIds(template.platforms, deps, ctx);
  }
  const channels = await pickChannels(ids, sends, deps, ctx);
  const timeZone = await workspaceTimeZone(deps, ctx);

  const repeat = isRecord(args.repeat)
    ? (args.repeat as unknown as RecurrenceRule)
    : null;

  let intent: Intent = 'draft';
  let at: Date | null = null;
  let channelTimes: Map<string, Date> | null = null;

  if (perChannelRaw.length > 0) {
    if (repeat) {
      refuse(
        'A repeating post goes out at one time — drop the per-channel times or the repeat.',
      );
    }
    channelTimes = new Map();
    for (const entry of perChannelRaw) {
      const id = typeof entry.channelId === 'string' ? entry.channelId : '';
      const raw = str(entry.at);
      if (!channels.some((c) => c.id === id)) {
        refuse(
          `Channel ${id} in channelTimes is not one of the post's channels.`,
        );
      }
      if (!raw) refuse(`Channel ${id} in channelTimes has no time.`);
      channelTimes.set(id, readTime(raw, timeZone, now));
    }
    const unset = channels.filter((c) => !channelTimes!.has(c.id));
    if (unset.length > 0) {
      refuse(
        `With a time per channel every channel needs one — ${channelNames(unset)} has none.`,
      );
    }
    intent = 'schedule';
    at = new Date(
      Math.min(...[...channelTimes.values()].map((d) => d.getTime())),
    );
  } else if (when === undefined || when === 'draft') {
    // Saving over a scheduled post without saying so would quietly take it
    // off the plan: the model must choose.
    if (when === undefined && stored?.row.status === 'scheduled') {
      refuse(
        'This post is scheduled. Pass when:"keep" to keep its time (it is re-scheduled with your edits), or when:"draft" to move it back to drafts.',
      );
    }
    if (repeat) {
      refuse('A repeat needs a time: pass when as a time or "queue".');
    }
  } else if (when === 'now') {
    if (repeat) refuse('Publishing now cannot repeat: pass a time instead.');
    intent = 'now';
  } else if (when === 'keep') {
    const kept = storedTime(stored);
    if (!kept || stored?.row.status !== 'scheduled') {
      refuse('when:"keep" is only for a post that is already scheduled.');
    }
    intent = 'schedule';
    at = future(kept, timeZone, now);
  } else if (when === 'queue') {
    intent = 'schedule';
    at = await nextQueueSlot(
      channels.map((c) => c.id),
      stored?.draft.id,
      deps,
      ctx,
    );
  } else {
    intent = 'schedule';
    at = readTime(String(args.when), timeZone, now);
  }

  const text =
    typeof args.text === 'string'
      ? args.text
      : (stored?.draft.base.text ?? template?.content.text ?? '');
  const mediaArg = Array.isArray(args.media) ? args.media : null;
  const mediaCount =
    mediaArg?.length ??
    stored?.draft.base.mediaItems.length ??
    template?.content.media?.length ??
    0;

  return {
    draftId: stored?.draft.id ?? givenId ?? randomUUID(),
    stored,
    template: template?.content ?? null,
    channels,
    timeZone,
    intent,
    at,
    channelTimes,
    repeat,
    text,
    mediaCount,
  };
}

/**
 * What the composer's header would offer on this post, from `approvalGate`:
 * clear to send, ask for approval, wait, or approve (the caller's call, not
 * Maestro's). A post already scheduled is left to the scheduler, which
 * sends a content edit back for approval itself.
 */
type ApprovalStage = 'clear' | 'ask' | 'waiting' | 'approve' | 'blocked';

async function approvalStage(
  plan: ComposePlan,
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<{ stage: ApprovalStage; view: DraftApprovalView | null }> {
  if (plan.stored?.row.status === 'scheduled') {
    return { stage: 'clear', view: null };
  }
  const [{ covers }, view] = await Promise.all([
    deps.approvalPolicy.forAuthor(ctx.workspaceId, ctx.userId),
    plan.stored
      ? deps.approvals.get(ctx.workspaceId, plan.draftId, ctx.userId, ctx.role)
      : Promise.resolve(null),
  ]);
  const required = Boolean(view?.required) || covers;
  if (!required || view?.state === 'approved') return { stage: 'clear', view };
  // The Owner never asks: their posts need no approval, and on anyone
  // else's they approve.
  const neverAsks = ctx.role === 'OWNER' || ctx.role === 'SUPER_ADMIN';
  const canRequest = !neverAsks && (view?.canRequest ?? true);
  if (view?.required && view.canApprove) return { stage: 'approve', view };
  if (canRequest) return { stage: 'ask', view };
  if (view?.required) return { stage: 'waiting', view };
  return { stage: 'blocked', view };
}

function whenWords(plan: ComposePlan): string {
  if (plan.channelTimes) {
    return plan.channels
      .map(
        (c) =>
          `${c.name} (${c.platform}) at ${localLabel(plan.channelTimes!.get(c.id)!.toISOString(), plan.timeZone)}`,
      )
      .join('; ');
  }
  return plan.at
    ? `${localLabel(plan.at.toISOString(), plan.timeZone)} (${plan.timeZone})`
    : '';
}

function repeatWords(rule: RecurrenceRule | null): string {
  if (!rule) return '';
  const every = rule.interval > 1 ? `every ${rule.interval} ` : 'every ';
  const unit = { daily: 'day', weekly: 'week', monthly: 'month' }[rule.freq];
  return ` It repeats ${every}${unit ?? rule.freq}${rule.interval > 1 ? 's' : ''}.`;
}

function contentWords(plan: ComposePlan): string {
  const lines: string[] = [];
  if (plan.text.trim()) lines.push(`"${excerpt(plan.text)}"`);
  if (plan.mediaCount > 0) {
    lines.push(
      plan.mediaCount === 1
        ? '1 media file attached.'
        : `${plan.mediaCount} media files attached.`,
    );
  }
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}

/**
 * The card's pin: every time resolved to the instant the card named. A new
 * post's id is not pinned — it does not exist until the run writes it, and
 * an id the store cannot find is refused as "not found".
 */
function pinnedTimes(plan: ComposePlan): Record<string, unknown> | undefined {
  if (plan.channelTimes) {
    return {
      [PINNED_CHANNEL_TIMES]: [...plan.channelTimes].map(([channelId, at]) => ({
        channelId,
        at: at.toISOString(),
      })),
    };
  }
  if (plan.intent === 'schedule' && plan.at) {
    return { [PINNED_WHEN]: plan.at.toISOString() };
  }
  return undefined;
}

/** The server-built card for a compose call that sends. */
async function composeConfirm(
  args: Record<string, unknown>,
  ctx: ToolContext,
  deps: ComposeToolDeps,
): Promise<ConfirmText> {
  const plan = await planCompose(withRealNewlines(args), deps, ctx);
  const { stage } = await approvalStage(plan, deps, ctx);
  const names = channelNames(plan.channels);
  const body = contentWords(plan);
  const pin = pinnedTimes(plan);
  if (stage === 'ask') {
    const goes =
      plan.intent === 'now'
        ? 'Once approved it stays a draft, ready to publish.'
        : `Once approved it goes out ${whenWords(plan)}.`;
    return {
      summary: `This post needs approval before it can go out. Send it for approval (to ${names})? ${goes}${body}`,
      yesLabel: 'Yes, send for approval',
      pin,
    };
  }
  if (plan.intent === 'now') {
    return {
      summary: `Publish this post now to ${names}?${body}`,
      yesLabel: 'Yes, publish',
      pin,
    };
  }
  const summary = plan.channelTimes
    ? `Schedule this post: ${whenWords(plan)}?`
    : `Schedule this post to ${names} for ${whenWords(plan)}?`;
  return {
    summary: `${summary}${repeatWords(plan.repeat)}${body}`,
    yesLabel: 'Yes, schedule',
    pin,
  };
}

/** The media a compose call attaches, each saved to the Library first. */
async function resolveMedia(
  raw: unknown[],
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<DraftMediaItem[]> {
  const out: DraftMediaItem[] = [];
  for (const spec of raw.filter(isRecord)) {
    const altText = str(spec.altText);
    const libraryItemId = str(spec.libraryItemId);
    const url = str(spec.url);
    if (libraryItemId) {
      let item: Awaited<ReturnType<MediaItemService['findOne']>>;
      try {
        item = await deps.library.findOne(ctx.workspaceId, libraryItemId);
      } catch {
        return refuse(
          `Library item ${libraryItemId} was not found in this workspace. Call search_library for the right id.`,
        );
      }
      if (item.isDeleted) {
        refuse(
          `Library item ${libraryItemId} is in the bin. Restore it first.`,
        );
      }
      out.push(libraryItemToDraftMedia(item, altText));
    } else if (url) {
      if (!/^https:\/\//i.test(url)) {
        refuse(
          'A media URL must be https (an attachment, a search result or a public link).',
        );
      }
      // The same import as the composer's "Add from link": the file is
      // checked, stored and becomes a Library item before the post uses it.
      const { libraryItem } = await deps.ingest.ingestRemoteUrl({
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        url,
      });
      if (!libraryItem) refuse(`The file at ${url} could not be saved.`);
      out.push(libraryItemToDraftMedia(libraryItem, altText));
    } else {
      refuse('Each media entry needs a libraryItemId or a url.');
    }
  }
  return out;
}

/** The composer's draft body for this call, before any send step. */
interface ComposedBody {
  base: BaseContent;
  perPlatform: Draft['perPlatform'];
  channels: ChannelTarget[];
  title?: string;
  campaignId?: string | null;
  labels?: string[];
  ignored: string[];
}

async function composeBody(
  args: Record<string, unknown>,
  plan: ComposePlan,
  deps: ComposeToolDeps,
  ctx: ToolContext,
): Promise<ComposedBody> {
  const stored = plan.stored?.draft;
  const mediaItems = Array.isArray(args.media)
    ? await resolveMedia(args.media, deps, ctx)
    : (stored?.base.mediaItems ??
      (plan.template ? templateMedia(plan.template) : []));
  const base: BaseContent = {
    text: plan.text,
    mediaItems,
    hashtags: stored?.base.hashtags ?? plan.template?.hashtags ?? [],
    mentions: stored?.base.mentions ?? [],
    ...(stored?.base.linkPreview
      ? { linkPreview: stored.base.linkPreview }
      : {}),
  };
  const poll = isRecord(args.poll)
    ? (args.poll as unknown as PollInput)
    : undefined;
  const thread = stringList(args.thread);
  const { perPlatform, ignored } = buildPerPlatform({
    stored: stored?.perPlatform,
    platforms: [...new Set(plan.channels.map((c) => c.platform))],
    caption: plan.text,
    ...(plan.template ? { template: plan.template } : {}),
    ...(typeof args.firstComment === 'string'
      ? { firstComment: args.firstComment }
      : {}),
    ...(thread.length ? { thread } : {}),
    ...(poll ? { poll } : {}),
    ...(Array.isArray(args.perChannel)
      ? {
          perChannel: (args.perChannel as unknown[]).filter(
            isRecord,
          ) as unknown as PerChannelInput[],
        }
      : {}),
  });
  const channels: ChannelTarget[] = plan.channels.map((c) => ({
    channelId: c.id,
    platform: c.platform,
    publishStatus: 'queued',
    retryCount: 0,
    ...(plan.channelTimes
      ? { scheduleAt: plan.channelTimes.get(c.id)!.toISOString() }
      : {}),
  }));
  const storedTitle = (plan.stored?.row.metadata as { title?: unknown } | null)
    ?.title;
  const title =
    typeof args.title === 'string'
      ? args.title
      : typeof storedTitle === 'string'
        ? storedTitle
        : undefined;
  return {
    base,
    perPlatform,
    channels,
    ...(title !== undefined ? { title } : {}),
    // "Absent keeps, present sets", as the composer's own bodies.
    ...('campaignId' in args
      ? { campaignId: (args.campaignId as string | null) ?? null }
      : {}),
    ...(Array.isArray(args.labels) ? { labels: stringList(args.labels) } : {}),
    ignored,
  };
}

/** The draft's schedule as a save stores it, so an approval can schedule it. */
function scheduleConfigOf(plan: ComposePlan): ScheduleConfig | undefined {
  if (plan.intent === 'schedule' && plan.at) {
    return plan.channelTimes
      ? { mode: 'per_channel', scheduleAt: plan.at.toISOString() }
      : {
          mode: 'all_same_time',
          scheduleAt: plan.at.toISOString(),
          ...(plan.repeat ? { recurrence: plan.repeat } : {}),
        };
  }
  if (plan.intent === 'now') return { mode: 'now' };
  return plan.stored?.draft.schedule;
}

function saveBody(body: ComposedBody, plan: ComposePlan): SaveDraftDto {
  const { ignored: _ignored, ...rest } = body;
  void _ignored;
  const schedule = scheduleConfigOf(plan);
  return withActiveFormatOnly({
    draftId: plan.draftId,
    ...rest,
    ...(schedule ? { schedule } : {}),
  });
}

/** The card's preview: what the post is, in the FE preview's shape. */
function previewOf(plan: ComposePlan, body: ComposedBody) {
  const scheduledAt = plan.at ? plan.at.toISOString() : null;
  return {
    intent:
      plan.intent === 'draft' ? ('draft' as const) : ('schedule' as const),
    proposal: {
      content: body.base.text,
      channelIds: plan.channels.map((c) => c.id),
      mediaUrls: body.base.mediaItems.map((m) => m.url),
      mediaTypes: body.base.mediaItems.map((m) => m.type),
      scheduledAt,
    },
    scheduledAtLabel: scheduledAt
      ? localLabel(scheduledAt, plan.timeZone)
      : null,
    timeZone: plan.timeZone,
    channels: plan.channels,
  };
}

async function runCompose(
  rawArgs: Record<string, unknown>,
  ctx: ToolContext,
  deps: ComposeToolDeps,
): Promise<unknown> {
  const args = withRealNewlines(rawArgs);
  const plan = await planCompose(args, deps, ctx);
  const body = await composeBody(args, plan, deps, ctx);
  const preview = previewOf(plan, body);
  const common = {
    kind: 'post' as const,
    ok: true as const,
    timeZone: plan.timeZone,
    channels: plan.channels.map((c) => ({
      id: c.id,
      platform: c.platform,
      name: c.name,
    })),
    ...(body.ignored.length ? { ignored: body.ignored } : {}),
    preview,
  };
  const done = async (postId: string, data: Record<string, unknown>) =>
    withReferences(
      { ...common, ...data },
      await referenceFor(deps, ctx, postId),
    );

  if (plan.intent === 'draft') {
    // A scheduled post moved back to drafts: its job is cancelled first,
    // as the Planner's "Move to drafts" does (and an approver's call when
    // it is someone else's post).
    if (plan.stored?.row.status === 'scheduled') {
      await deps.scheduling.cancel(
        ctx.workspaceId,
        plan.draftId,
        ctx.userId,
        ctx.role,
      );
    }
    const saved = await deps.drafts.upsert(
      ctx.workspaceId,
      ctx.userId,
      saveBody(body, plan),
      ctx.role,
    );
    return done(saved.id, {
      action: 'drafted',
      post: { id: saved.id, status: saved.status },
    });
  }

  const { stage, view } = await approvalStage(plan, deps, ctx);
  if (stage === 'approve') {
    return fail(
      'This post is waiting for approval, and you are an approver: approve it from Approvals in the app first. Nothing was sent.',
    );
  }
  if (stage === 'waiting') {
    return fail(
      'This post is already waiting for approval from someone else. Nothing was sent.',
    );
  }
  if (stage === 'blocked') {
    return fail(
      'This post needs approval, and only its author or an approver can ask for it. Nothing was sent.',
    );
  }
  if (stage === 'ask') {
    // The composer's "Send for approval": the whole draft is saved, then
    // the request made. A dated draft is scheduled by the approval itself.
    const saved = await deps.drafts.upsert(
      ctx.workspaceId,
      ctx.userId,
      saveBody(body, plan),
      ctx.role,
    );
    const asked = await deps.approvals.setRequired(
      ctx.workspaceId,
      saved.id,
      ctx.userId,
      ctx.role,
      true,
    );
    return done(saved.id, {
      action: 'approval_requested',
      post: { id: saved.id, status: saved.status },
      approval: {
        state: asked.state,
        resubmitted: Boolean(view?.rejectedAt),
      },
      ...(plan.at
        ? { scheduledAt: plan.at.toISOString(), localTime: whenWords(plan) }
        : {}),
      message:
        plan.intent === 'now'
          ? 'Sent for approval. Once approved it stays a draft, ready to publish.'
          : `Sent for approval. Once approved it goes out ${whenWords(plan)}.`,
    });
  }

  const { ignored: _ignored, ...send } = body;
  void _ignored;

  if (plan.intent === 'now') {
    const dto: PublishDraftDto = {
      draftId: plan.draftId,
      ...send,
      schedule: { mode: 'now' },
    };
    const prepared = prepareComposerSend(dto);
    const result = await deps.publisher.publishInline(
      ctx.workspaceId,
      ctx.userId,
      {
        draftId: prepared.draftId,
        base: prepared.base,
        perPlatform: prepared.perPlatform,
        channels: prepared.channels,
        schedule: prepared.schedule,
        campaignId: prepared.campaignId,
        labels: prepared.labels,
      },
    );
    const nameById = new Map(plan.channels.map((c) => [c.id, c.name]));
    return done(result.postId, {
      action: 'published',
      post: { id: result.postId, status: result.draftStatus },
      results: result.channels.map((c) => ({
        channel: nameById.get(String(c.channelId)) ?? String(c.channelId),
        platform: c.platform,
        status: c.publishStatus,
        ...(c.platformPostUrl ? { url: c.platformPostUrl } : {}),
        ...(c.errorMessage ? { error: c.errorMessage } : {}),
      })),
    });
  }

  const dto: ScheduleDraftDto = {
    draftId: plan.draftId,
    scheduledAt: plan.at!.toISOString(),
    ...send,
    ...(plan.repeat ? { recurrence: plan.repeat } : {}),
    ...(plan.channelTimes ? { scheduleMode: 'per_channel' as const } : {}),
  };
  const { notifyApprovers, ...result } = await deps.scheduling.schedule(
    ctx.workspaceId,
    ctx.userId,
    prepareComposerSend(dto),
    ctx.role,
  );
  // As the composer's controller: only the call that wrote the request
  // tells the approvers.
  if (notifyApprovers) {
    await deps.approvals.notifySentBack(ctx.workspaceId, result.postId);
  }
  if (result.status === 'draft') {
    return done(result.postId, {
      action: 'approval_requested',
      post: { id: result.postId, status: 'draft' },
      scheduledAt: result.scheduledAt,
      localTime: localLabel(result.scheduledAt, plan.timeZone),
      message: `Your edit sent this scheduled post back for approval. Once approved it goes out ${localLabel(result.scheduledAt, plan.timeZone)} (${plan.timeZone}).`,
    });
  }
  return done(result.postId, {
    action: 'scheduled',
    post: { id: result.postId, status: result.status },
    scheduledAt: result.scheduledAt,
    localTime: localLabel(result.scheduledAt, plan.timeZone),
    ...(result.siblings
      ? {
          siblings: result.siblings.map((s) => ({
            postId: s.postId,
            scheduledAt: s.scheduledAt,
            localTime: localLabel(s.scheduledAt, plan.timeZone),
            channelIds: s.channelIds,
          })),
        }
      : {}),
  });
}

// ─── manage_post ───────────────────────────────────────────────────────────

export const MANAGE_ACTIONS = [
  'schedule',
  'reschedule',
  'unschedule',
  'delete',
  'retry',
  'duplicate',
  'mark_ready',
] as const;
type ManageAction = (typeof MANAGE_ACTIONS)[number];

function actionOf(args: Record<string, unknown>): ManageAction | undefined {
  return MANAGE_ACTIONS.find((a) => a === args.action);
}

const RETRYABLE = new Set(['failed', 'partially_published', 'partial_success']);

interface ManagePlan {
  action: ManageAction;
  post: PostRow;
  timeZone: string;
  at: Date | null;
}

function platformsOf(post: PostRow): string[] {
  const targets = Array.isArray(post.targets)
    ? (post.targets as Array<{ platform?: string }>)
    : [];
  return [...new Set(targets.map((t) => String(t.platform ?? '')))].filter(
    Boolean,
  );
}

function channelIdsOf(post: PostRow): string[] {
  const targets = Array.isArray(post.targets)
    ? (post.targets as Array<{ channelId?: unknown }>)
    : [];
  return [
    ...new Set(
      targets.map((t) => (typeof t.channelId === 'string' ? t.channelId : '')),
    ),
  ].filter(Boolean);
}

async function planManage(
  rawArgs: Record<string, unknown>,
  deps: ComposeToolDeps,
  ctx: ToolContext,
  now: Date = new Date(),
): Promise<ManagePlan> {
  const args = withPinnedTimes(rawArgs, ctx);
  const action = actionOf(args);
  if (!action) refuse(`action must be one of ${MANAGE_ACTIONS.join(', ')}.`);
  const postId = str(args.postId) ?? '';
  let post: PostRow;
  try {
    if (!UUID_RE.test(postId)) throw new Error('bad id');
    post = await deps.posts.getPost(postId, ctx.workspaceId);
  } catch {
    return refuse(
      `Post ${postId || '(none)'} was not found in this workspace. Call list_posts for the right id.`,
    );
  }
  const timeZone = await workspaceTimeZone(deps, ctx);
  const status = String(post.status);
  let at: Date | null = null;

  if (action === 'schedule' || action === 'reschedule') {
    if (action === 'schedule' && status !== 'draft') {
      refuse(
        'Only a draft can be scheduled. Use "reschedule" to move a scheduled post.',
      );
    }
    if (action === 'reschedule' && status !== 'scheduled') {
      refuse(
        'Only a scheduled post can be rescheduled. Use "schedule" for a draft.',
      );
    }
    const when = str(args.when);
    if (!when) refuse(`A ${action} needs a time in "when", or "queue".`);
    at =
      when.toLowerCase() === 'queue'
        ? await nextQueueSlot(channelIdsOf(post), post.id, deps, ctx)
        : readTime(when, timeZone, now);
  }
  if (action === 'unschedule' && status !== 'scheduled') {
    refuse('Only a scheduled post can be unscheduled.');
  }
  if (action === 'retry' && !RETRYABLE.has(status)) {
    refuse('Only a post that failed (on some or all channels) can be retried.');
  }
  if (action === 'mark_ready' && status !== 'draft') {
    refuse('Only a draft can be marked ready.');
  }
  return { action, post, timeZone, at };
}

/** The policy each manage_post action runs under, matching its REST route. */
export function managePolicy(args: Record<string, unknown>): ToolPolicy {
  switch (actionOf(args)) {
    case 'schedule':
    case 'reschedule':
    case 'retry':
      return {
        access: 'posts:publish',
        risk: 'R2',
        bridge: 'typed-yes',
      };
    case 'delete':
      return {
        access: 'posts:draft',
        risk: 'R2',
        alwaysConfirm: true,
        bridge: 'web-only',
      };
    default:
      // unschedule (PUT /posts/:id with no time), duplicate, mark_ready:
      // reversible in-app writes on the `posts:draft` routes.
      return { access: 'posts:draft', risk: 'R1' };
  }
}

async function manageConfirm(
  args: Record<string, unknown>,
  ctx: ToolContext,
  deps: ComposeToolDeps,
): Promise<ConfirmText> {
  const plan = await planManage(args, deps, ctx);
  const caption = (plan.post.content ?? '').trim();
  const body = caption ? `\n\n"${excerpt(caption)}"` : '';
  const to = platformsOf(plan.post).join(', ') || 'its channels';
  const when = plan.at
    ? `${localLabel(plan.at.toISOString(), plan.timeZone)} (${plan.timeZone})`
    : '';
  const pin = plan.at ? { [PINNED_WHEN]: plan.at.toISOString() } : undefined;
  switch (plan.action) {
    case 'schedule':
      return {
        summary: `Schedule this draft to ${to} for ${when}?${body}`,
        yesLabel: 'Yes, schedule',
        pin,
      };
    case 'reschedule':
      return {
        summary: `Move this post (to ${to}) to ${when}?${body}`,
        yesLabel: 'Yes, reschedule',
        pin,
      };
    case 'retry':
      return {
        summary: `Publish this post again now to ${to}? Channels that already published it are not posted twice.${body}`,
        yesLabel: 'Yes, publish again',
      };
    default:
      return {
        summary: `Delete this post? It leaves the Planner (and its schedule, if any).${body}`,
        yesLabel: 'Yes, delete',
      };
  }
}

async function runManage(
  args: Record<string, unknown>,
  ctx: ToolContext,
  deps: ComposeToolDeps,
): Promise<unknown> {
  const plan = await planManage(args, deps, ctx);
  const { post, timeZone } = plan;
  const ws = ctx.workspaceId;
  const done = async (postId: string, data: Record<string, unknown>) =>
    withReferences(
      { kind: 'post' as const, ok: true, timeZone, ...data },
      await referenceFor(deps, ctx, postId),
    );

  switch (plan.action) {
    case 'schedule':
    case 'reschedule': {
      // The Planner's schedule / move: PUT /posts/:id with the new time.
      const row = await deps.posts.updatePost(
        post.id,
        ws,
        ctx.userId,
        { scheduledAt: plan.at },
        ctx.role,
      );
      const iso = plan.at!.toISOString();
      return done(row.id, {
        action: plan.action === 'schedule' ? 'scheduled' : 'rescheduled',
        post: { id: row.id, status: row.status },
        scheduledAt: iso,
        localTime: localLabel(iso, timeZone),
      });
    }
    case 'unschedule': {
      const row = await deps.posts.updatePost(
        post.id,
        ws,
        ctx.userId,
        { scheduledAt: null },
        ctx.role,
      );
      return done(row.id, {
        action: 'unscheduled',
        post: { id: row.id, status: row.status },
      });
    }
    case 'delete': {
      await deps.posts.deletePost(post.id, ws, ctx.userId, ctx.role);
      return {
        kind: 'post' as const,
        ok: true,
        action: 'deleted',
        post: { id: post.id },
      };
    }
    case 'retry': {
      const row = await deps.posts.publishPost(post.id, ws, ctx.userId, {
        triggeredBy: 'user',
      });
      const targets = Array.isArray(row.targets)
        ? (row.targets as Array<{
            platform?: string;
            status?: string;
            platformPostUrl?: string;
            errorMessage?: string;
          }>)
        : [];
      return done(row.id, {
        action: 'retried',
        post: { id: row.id, status: row.status },
        results: targets.map((t) => ({
          platform: t.platform,
          status: t.status,
          ...(t.platformPostUrl ? { url: t.platformPostUrl } : {}),
          ...(t.errorMessage ? { error: t.errorMessage } : {}),
        })),
      });
    }
    case 'duplicate': {
      const copy = await deps.postDrafts.duplicate(ws, post.id, ctx.userId);
      return done(copy.id, {
        action: 'duplicated',
        post: { id: copy.id, status: copy.status },
        sourceId: post.id,
      });
    }
    case 'mark_ready': {
      const ready = args.ready !== false;
      const row = await deps.postDrafts.setReady(
        ws,
        post.id,
        ctx.userId,
        ctx.role,
        ready,
      );
      return done(row.id, {
        action: ready ? 'marked_ready' : 'unmarked_ready',
        post: { id: row.id, status: row.status },
      });
    }
  }
}

// ─── get_posting_slots ─────────────────────────────────────────────────────

const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

function hourLabel(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h} ${hour < 12 ? 'AM' : 'PM'}`;
}

async function runSlots(
  args: Record<string, unknown>,
  ctx: ToolContext,
  deps: ComposeToolDeps,
): Promise<unknown> {
  const include = str(args.include) ?? 'both';
  const channelIds = [...new Set(stringList(args.channelIds))];
  if (channelIds.some((id) => !/^[1-9]\d*$/.test(id))) {
    return fail(
      'Channel ids are numbers — pass the ids list_channels returns.',
    );
  }
  const excludePostId = str(args.postId);
  const out: Record<string, unknown> = {
    kind: 'posting_slots',
    ok: true,
  };
  if (include !== 'best_times') {
    const q = await deps.queue.get(ctx.workspaceId, ctx.userId, {
      channelIds,
      ...(excludePostId && UUID_RE.test(excludePostId)
        ? { excludePostId }
        : {}),
    });
    out.timeZone = q.timezone;
    out.queue = {
      slots: q.slots.map((s) => ({
        weekday: WEEKDAY_NAMES[s.weekday] ?? String(s.weekday),
        time: s.time,
      })),
      nextFree: q.nextFree,
      nextFreeLabel: q.nextFree ? localLabel(q.nextFree, q.timezone) : null,
      ...(q.headroom.limit >= 0
        ? { perChannelLimit: q.headroom.limit, queued: q.headroom.queued }
        : {}),
    };
  }
  if (include !== 'queue') {
    const best = await deps.bestTimes.getForWorkspace(
      ctx.workspaceId,
      ctx.userId,
    );
    out.timeZone = best.timezone;
    const wanted = new Set(channelIds);
    out.bestTimes = best.channels
      .filter((c) => wanted.size === 0 || wanted.has(String(c.channelId)))
      .map((c) => ({
        channelId: String(c.channelId),
        platform: c.platform,
        source: c.source,
        times: c.windows.slice(0, 3).map((w) => ({
          label: `${WEEKDAY_NAMES[w.weekday] ?? w.weekday} ${hourLabel(w.hour)}`,
          ...(w.multiplier !== null ? { multiplier: w.multiplier } : {}),
        })),
      }));
  }
  return out;
}

// ─── the tools ─────────────────────────────────────────────────────────────

/** A refusal the model reads, or the original error for a real failure. */
async function guarded(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (err) {
    const message = refusalMessage(err);
    if (message !== null) return fail(message);
    throw err;
  }
}

/** Confirm text, or a refusal thrown as a readable error (no card shown). */
async function confirming(
  run: () => Promise<ConfirmText>,
): Promise<ConfirmText> {
  try {
    return await run();
  } catch (err) {
    const message = refusalMessage(err);
    if (message !== null) throw new Error(message);
    throw err;
  }
}

const TIME_DESCRIPTION =
  'In the user\'s own clock, 24-hour: "<day> HH:mm" (day = today, tomorrow or a weekday — the server works out the date, never compute one yourself) or "YYYY-MM-DDTHH:mm" for a calendar date. No zone: the workspace timezone is applied.';

const PLATFORMS = [
  'twitter',
  'instagram',
  'facebook',
  'linkedin',
  'youtube',
  'tiktok',
  'pinterest',
  'threads',
  'bluesky',
  'mastodon',
  'reddit',
  'google_business',
] as const;

export function createComposeTools(
  deps: ComposeToolDeps,
): AgentToolDefinition[] {
  return [
    {
      name: 'compose_post',
      description:
        'Create a post, or edit one (pass draftId), exactly as the composer does. `when` decides what happens: leave it out or "draft" to SAVE a draft (no confirmation); a time, "queue" (next free queue slot), "keep" (an already-scheduled post keeps its time) or channelTimes to SCHEDULE; "now" to PUBLISH now. Scheduling and publishing are OUTWARD-FACING: depending on the user\'s setting a confirm card comes back first — STOP then; the app runs it when they approve. If the workspace needs this post approved, it is sent for approval instead and the result says so. Resolve channel ids with list_channels and media with search_library first. Report only what the result says happened.' +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        draftId: z
          .string()
          .optional()
          .describe(
            'The post to edit (from list_posts / get_post or an earlier compose_post). Omit to create a new post.',
          ),
        channelIds: z
          .array(z.string())
          .optional()
          .describe(
            'Channel ids from list_channels (e.g. ["12","15"]). Required for a new post unless templateId names networks; on an edit, omit to keep the post\'s channels.',
          ),
        text: z
          .string()
          .optional()
          .describe(
            'The caption shared by every channel, exactly as posted — hashtags included, at the end: only what is in here is posted, not what you wrote in your reply. Never invent a fact in it: a price, discount, date, deadline, stock level, ingredient, award, or a person\'s experience or results goes in only if the user, the brand kit or a tool result gave it. Not told the discount? Write "our summer sale is on", never "up to 50% off". {a|b} spintax is resolved the way the composer resolves it. On an edit, omit to keep.',
          ),
        title: z
          .string()
          .optional()
          .describe("The draft's own name in the app."),
        media: z
          .array(
            z.object({
              libraryItemId: z
                .string()
                .optional()
                .describe('A Library item id (search_library).'),
              url: z
                .string()
                .optional()
                .describe(
                  'An https file URL (a chat attachment, a search_media result): saved to the Library first.',
                ),
              altText: z.string().optional(),
            }),
          )
          .optional()
          .describe(
            "Images, videos, GIFs or documents, in order. Replaces the post's media; omit to keep.",
          ),
        perChannel: z
          .array(
            z.object({
              platform: z.enum(PLATFORMS),
              text: z
                .string()
                .optional()
                .describe(
                  "This platform's own caption instead of the shared one.",
                ),
              settings: z
                .record(z.string(), z.unknown())
                .optional()
                .describe(
                  "The platform's own fields, as the composer stores them: e.g. youtube {title, description, privacyStatus:'public'|'unlisted'|'private', madeForKids}, tiktok {privacyLevel:'PUBLIC_TO_EVERYONE'|'MUTUAL_FOLLOW_FRIENDS'|'FOLLOWER_OF_CREATOR'|'SELF_ONLY', allowComments, allowDuet, allowStitch}, pinterest {title, boardId, destinationLink}, instagram {postType:'feed'|'reel'|'story'}, linkedin {visibility:'public'|'connections'|'logged_in'}.",
                ),
            }),
          )
          .optional(),
        thread: z
          .array(z.string())
          .optional()
          .describe(
            'Posts 2, 3… of a thread on X, Threads, Bluesky and Mastodon (post 1 is the caption).',
          ),
        poll: z
          .object({
            options: z.array(z.string()).min(2).max(4),
            durationMinutes: z.number().int().positive().optional(),
            question: z
              .string()
              .optional()
              .describe('LinkedIn only; defaults to the caption.'),
          })
          .optional()
          .describe('A poll on X, Threads, Mastodon and LinkedIn.'),
        firstComment: z
          .string()
          .optional()
          .describe(
            'Posted as the first comment on Instagram, Facebook, LinkedIn and YouTube.',
          ),
        labels: z
          .array(z.string())
          .optional()
          .describe(
            "Label names; replaces the post's labels ([] clears). Omit to keep.",
          ),
        campaignId: z
          .string()
          .nullable()
          .optional()
          .describe(
            'File the post under this campaign (null unlinks). Omit to keep.',
          ),
        templateId: z
          .string()
          .optional()
          .describe(
            'Start from this Library template: its caption, media, networks and settings (what you pass wins).',
          ),
        when: z
          .string()
          .optional()
          .describe(
            `"draft" (default), "now", "queue", "keep", or a time. Leave out unless the user asked to schedule or publish: a date in the news itself ("she starts Monday", "the sale ends Friday") is content, not a posting time. ${TIME_DESCRIPTION}`,
          ),
        channelTimes: z
          .array(z.object({ channelId: z.string(), at: z.string() }))
          .optional()
          .describe(
            `A different time for each channel (every channel needs one). ${TIME_DESCRIPTION}`,
          ),
        repeat: z
          .object({
            freq: z.enum(['daily', 'weekly', 'monthly']),
            interval: z.number().int().positive(),
            byWeekday: z.array(z.number().int().min(0).max(6)).optional(),
            ends: z.union([
              z.object({ type: z.literal('never') }),
              z.object({
                type: z.literal('after'),
                count: z.number().int().positive(),
              }),
              z.object({ type: z.literal('on'), date: z.string() }),
            ]),
            rotateVariations: z.literal(true).optional(),
          })
          .optional()
          .describe('Repeat a scheduled post (needs a single time).'),
        // In the schema so the approval path's parse keeps the pin.
        [PINNED_WHEN]: z.string().optional().describe(PINNED_HINT),
        [PINNED_CHANNEL_TIMES]: z
          .array(z.object({ channelId: z.string(), at: z.string() }))
          .optional()
          .describe(PINNED_HINT),
      },
      // pinKeys on both branches, so a pinned time is stripped from a
      // draft save too (it would otherwise turn it into a schedule).
      policy: (args) =>
        composeSends(args)
          ? {
              access: 'posts:publish',
              risk: 'R2',
              // Owner: publishing follows the user's confirm setting; a typed
              // "yes" on a bridge may release it.
              bridge: 'typed-yes',
              pinKeys: COMPOSE_PIN_KEYS,
              confirm: (a, ctx) =>
                confirming(() => composeConfirm(a, ctx, deps)),
            }
          : { access: 'posts:draft', risk: 'R1', pinKeys: COMPOSE_PIN_KEYS },
      handler: (args, ctx) => guarded(() => runCompose(args, ctx, deps)),
    },

    {
      name: 'manage_post',
      description:
        'Act on an existing post, as the Planner\'s post menu does: "schedule" a draft or "reschedule" a scheduled post (pass when), "unschedule" (back to drafts), "delete", "retry" a failed post, "duplicate" into a new draft, "mark_ready" (ready:false clears it). Schedule, reschedule and retry are OUTWARD-FACING and may return a confirm card — STOP then. Delete ALWAYS asks and can only be approved in the app.' +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        action: z.enum(MANAGE_ACTIONS),
        postId: z.string().describe('The post id (list_posts / get_post).'),
        when: z
          .string()
          .optional()
          .describe(
            `schedule / reschedule: a time or "queue". ${TIME_DESCRIPTION}`,
          ),
        ready: z
          .boolean()
          .optional()
          .describe('mark_ready only: false clears the flag.'),
        // In the schema so the approval path's parse keeps the pin.
        [PINNED_WHEN]: z.string().optional().describe(PINNED_HINT),
      },
      policy: (args) => {
        // pinKeys on every action, so a pinned time is stripped everywhere.
        const p: ToolPolicy = {
          ...managePolicy(args),
          pinKeys: MANAGE_PIN_KEYS,
        };
        return p.risk === 'R2'
          ? {
              ...p,
              confirm: (a, ctx) =>
                confirming(() => manageConfirm(a, ctx, deps)),
            }
          : p;
      },
      handler: (args, ctx) => guarded(() => runManage(args, ctx, deps)),
    },

    {
      name: 'get_posting_slots',
      description:
        "The user's posting queue (weekly slots and the next free one) and the best times to post per channel, in the workspace timezone. Read-only. Use it before scheduling to suggest a time.",
      inputSchema: {
        include: z.enum(['queue', 'best_times', 'both']).optional(),
        channelIds: z
          .array(z.string())
          .optional()
          .describe('Only these channels (list_channels ids). Omit for all.'),
        postId: z
          .string()
          .optional()
          .describe(
            'A post being rescheduled, so its own slot counts as free.',
          ),
      },
      policy: { access: 'posts:view', risk: 'R0' },
      handler: (args, ctx) => guarded(() => runSlots(args, ctx, deps)),
    },
  ];
}
