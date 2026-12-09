import { HttpException } from '@nestjs/common';
import { z } from 'zod';
import type { ChannelService } from '../../channels/services/channel.service';
import type { WorkspaceService } from '../../workspace/workspace.service';
import type { PostService } from '../../posts/services/post.service';
import { CAPTION_MAX } from '../../posts/dto/post.dto';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { confirmCard } from './confirm';
import {
  addDays,
  dateKey,
  humanTime,
  weekdayOf,
  zonedDateTime,
} from './planner.tools';
import {
  POST_PREVIEW_KIND,
  storedPreview,
  type PostPreview,
  type PostPreviewChannel,
  type PostPreviewIntent,
  type PostPreviewResult,
} from './post-preview';
import { REFERENCE_USAGE_HINT, withReferences } from './references';
import { postReference, type PostRow } from './post.tools';
import {
  claimForWrite,
  committedSchedule,
  sameProposal,
  settleClaims,
  type PreviewStore,
} from './post-preview-ledger';

/**
 * Composing a NEW post from chat: `create_post` (a draft) and `schedule_post`.
 *
 * Both are propose-then-commit. The first call writes nothing — it validates
 * the post and returns a preview card (see post-preview.ts) for the user to
 * Save, Schedule or Publish. A post is written only on a call carrying
 * `confirmed:true`, which comes from the user's click on the card, from their
 * "Yes" on a confirm card, or from the user telling the agent in words.
 *
 * One exception, the owner's decision (2026-12-09): with "confirm before
 * sending" OFF, `schedule_post` with a time the user STATED schedules on the
 * first call — the stated day and time are the go-ahead. With the setting ON
 * a Yes/No card (the same gate `publish_post` uses) stands in between.
 *
 * Every write goes through PostService.createPost — the same path as the REST
 * route — so channel validation, the queue ceiling, the approval policy and
 * the publish job are all the service's, not re-implemented here.
 */

/** What the compose tools need beyond PostService. */
export interface PostComposeDeps {
  channels: Pick<ChannelService, 'getWorkspaceChannels'>;
  workspaces: Pick<WorkspaceService, 'findDetail'>;
  /** The chat's messages: where the previews a write must claim live. */
  previews: PreviewStore;
}

/** v1 is image-only (approved), and a carousel tops out around ten. */
const MAX_MEDIA = 10;
/** More than any one post sensibly targets; keeps a stray list bounded. */
const MAX_CHANNELS = 25;

/** A wall-clock time with no zone: "2026-12-15T17:00" (seconds optional). */
const WALL_CLOCK = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/;

/** A named day and a 24-hour time: "tuesday 17:00", "tomorrow 9:30". */
const NAMED_DAY =
  /^(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+(\d{1,2}):(\d{2})$/i;

const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

type Failure = { kind: 'post'; ok: false; message: string };

function fail(message: string): Failure {
  return { kind: 'post', ok: false, message };
}

function excerpt(text: string, n = 120): string {
  const s = text.trim().replace(/\s+/g, ' ');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** Defensive string-array read: the approval path hands stored args back. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
}

function isPublicHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * The zone the workspace plans in.
 *
 * Read with `findDetail` (no owner filter) rather than `findOne`, which only
 * answers the OWNER — a member scheduling "5pm" would otherwise get 5pm UTC.
 * Falls back to UTC, and the card says "(UTC)", so a fallback is visible on
 * the very card the user confirms rather than silently wrong.
 */
async function workspaceTimeZone(
  deps: PostComposeDeps,
  ctx: ToolContext,
): Promise<string> {
  try {
    const ws = (await deps.workspaces.findDetail(ctx.workspaceId)) as {
      timezone?: unknown;
    };
    const tz = ws?.timezone;
    if (typeof tz !== 'string' || !tz.trim()) return 'UTC';
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

/**
 * Read the time the model passed.
 *
 * A bare wall-clock time is the user's own clock, resolved in the workspace
 * zone — the model is told not to do zone arithmetic. Anything carrying a
 * zone (the card's picker sends a UTC instant) is taken as the instant it
 * names. Returns null for anything unreadable rather than guessing.
 */
function parseWhen(value: string, timeZone: string): Date | null {
  const wall = WALL_CLOCK.exec(value.trim());
  if (wall) {
    return zonedDateTime(wall[1], Number(wall[2]), Number(wall[3]), timeZone);
  }
  const named = NAMED_DAY.exec(value.trim());
  if (named) return namedDayTime(named, timeZone);
  // Only a full ISO date-time with an explicit zone — never Date's lenient
  // parsing of free text like "March 4".
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(
      value.trim(),
    )
  ) {
    return null;
  }
  const at = new Date(value.trim());
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * "Tuesday at 5pm", resolved in the workspace's calendar.
 *
 * The model is told never to work out a date itself — it does not know what
 * day it is where the user lives — so a weekday is resolved HERE, the way the
 * Planner tools resolve "this week". A weekday means its soonest occurrence
 * still ahead: today if that time has not passed yet, otherwise next week.
 * "today" never rolls over: a time already gone is refused as past, rather
 * than quietly moved to tomorrow.
 */
function namedDayTime(m: RegExpExecArray, timeZone: string): Date | null {
  const day = m[1].toLowerCase();
  const hour = Number(m[2]);
  const minute = Number(m[3]);
  const today = dateKey(new Date(Date.now()).toISOString(), timeZone);

  if (day === 'today') return zonedDateTime(today, hour, minute, timeZone);
  if (day === 'tomorrow') {
    return zonedDateTime(addDays(today, 1), hour, minute, timeZone);
  }
  const ahead = (WEEKDAYS.indexOf(day) - weekdayOf(today) + 7) % 7;
  const first = zonedDateTime(addDays(today, ahead), hour, minute, timeZone);
  if (!first) return null;
  return first.getTime() > Date.now()
    ? first
    : zonedDateTime(addDays(today, ahead + 7), hour, minute, timeZone);
}

interface Validated {
  ok: true;
  content: string;
  channelIds: string[];
  mediaUrls: string[];
  channels: PostPreviewChannel[];
  timeZone: string;
  when: Date | null;
}

/**
 * Check a proposed post the way the composer would before showing it.
 *
 * Done on EVERY call, preview included: a preview for a channel that does not
 * exist or cannot publish is a card whose buttons can only fail. The service
 * checks channels again when it writes — this is the early, friendly copy of
 * that check, not a replacement for it.
 */
async function validate(
  args: Record<string, unknown>,
  ctx: ToolContext,
  deps: PostComposeDeps,
): Promise<Validated | Failure> {
  const content = typeof args.content === 'string' ? args.content.trim() : '';
  const mediaUrls = stringList(args.mediaUrls);
  const channelIds = [...new Set(stringList(args.channelIds))];

  if (content.length > CAPTION_MAX) {
    return fail('That caption is too long for any platform.');
  }
  if (mediaUrls.length > MAX_MEDIA) {
    return fail(`A post can carry at most ${MAX_MEDIA} images.`);
  }
  if (mediaUrls.some((u) => !isPublicHttpUrl(u))) {
    return fail(
      'Each image must be a public image URL (http or https) — use one from search_media, the library, or an attachment.',
    );
  }
  if (!content && mediaUrls.length === 0) {
    return fail('A post needs some text or an image.');
  }
  if (channelIds.length === 0) {
    return fail('Pick at least one channel to post to.');
  }
  if (channelIds.length > MAX_CHANNELS) {
    return fail(`A post can target at most ${MAX_CHANNELS} channels.`);
  }
  if (channelIds.some((id) => !/^\d+$/.test(id))) {
    return fail(
      'Channel ids are numbers — call list_channels and pass the ids it returns, not platform names.',
    );
  }

  const live = await deps.channels.getWorkspaceChannels(ctx.workspaceId);
  const byId = new Map(live.map((ch) => [String(ch.id), ch]));

  const missing = channelIds.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    return fail(
      `Channel ${missing.join(', ')} was not found in this workspace. Call list_channels for the right ids.`,
    );
  }
  const picked = channelIds.map((id) => byId.get(id)!);

  const nameOf = (ch: (typeof picked)[number]) =>
    ch.displayName || ch.accountName || ch.platform;

  const integrations = picked.filter((ch) => ch.category === 'integration');
  if (integrations.length > 0) {
    return fail(
      `${integrations.map(nameOf).join(', ')} is a connected tool, not a social channel — you can't publish a post to it.`,
    );
  }
  const disconnected = picked.filter(
    (ch) => ch.connectionStatus !== 'connected',
  );
  if (disconnected.length > 0) {
    return fail(
      `${disconnected.map(nameOf).join(', ')} needs to be reconnected before it can post.`,
    );
  }
  const locked = picked.filter((ch) => ch.isActive === false);
  if (locked.length > 0) {
    return fail(
      `${locked.map(nameOf).join(', ')} is locked by the current plan. Upgrade or free up a channel slot to use it.`,
    );
  }

  const timeZone = await workspaceTimeZone(deps, ctx);

  let when: Date | null = null;
  const rawWhen =
    typeof args.scheduledAt === 'string' ? args.scheduledAt.trim() : '';
  if (rawWhen) {
    when = parseWhen(rawWhen, timeZone);
    if (!when) {
      return fail(
        `I couldn't read "${rawWhen}" as a time. Pass "<day> HH:mm" (day = today, tomorrow or a weekday) or "YYYY-MM-DDTHH:mm", 24-hour, in the user's own clock.`,
      );
    }
    if (when.getTime() <= Date.now()) {
      return fail(
        `${humanTime(when.toISOString(), timeZone)} (${timeZone}) has already passed. Pick a time in the future.`,
      );
    }
  }

  return {
    ok: true,
    content,
    channelIds,
    mediaUrls,
    channels: picked.map((ch) => ({
      id: String(ch.id),
      platform: ch.platform,
      name: nameOf(ch),
      username: ch.username ?? null,
      avatarUrl: ch.profilePictureUrl ?? null,
    })),
    timeZone,
    when,
  };
}

function previewOf(intent: PostPreviewIntent, v: Validated): PostPreview {
  const scheduledAt = v.when ? v.when.toISOString() : null;
  return {
    intent,
    proposal: {
      content: v.content,
      channelIds: v.channelIds,
      mediaUrls: v.mediaUrls,
      scheduledAt,
    },
    scheduledAtLabel: scheduledAt ? humanTime(scheduledAt, v.timeZone) : null,
    timeZone: v.timeZone,
    channels: v.channels,
  };
}

const PREVIEW_INSTRUCTION =
  'A preview card is now showing the user this post with Save, Schedule and Publish buttons. NOTHING has been saved, scheduled or published yet — never say it has. STOP and end your turn with one short line inviting them to review it; do not repeat the caption. The card commits it when they click. If they answer in words instead: "save it" → call create_post again with the SAME arguments plus confirmed:true; "schedule it for <time>" → call schedule_post with the same arguments and that scheduledAt (it confirms or schedules on its own — do not add confirmed:true); "publish it now" → save it with create_post (confirmed:true), then call publish_post with the new post id. On a plain-text channel with no card, show the caption in your reply and ask which of the three they want.';

function previewResult(preview: PostPreview): PostPreviewResult {
  return {
    kind: POST_PREVIEW_KIND,
    ok: true,
    ...storedPreview(preview),
    instruction: PREVIEW_INSTRUCTION,
  };
}

const MAYBE_WRITTEN =
  'Something went wrong while saving, and the post may have been saved anyway. Do NOT retry — check the Planner first, and only try again if it is not there.';

const ALREADY_SCHEDULED =
  'This post is already scheduled for that time, so nothing new was created.';
const MAYBE_ALREADY_SCHEDULED =
  'An earlier attempt to schedule this same post for that time may have been saved. Nothing new was created — check the Planner, and only try again if it is not there.';

/**
 * The post this direct schedule would duplicate, if any.
 *
 * A direct schedule has no preview to claim, so nothing else stops a second
 * identical call (a model retrying after "may have been saved") from making
 * a second post. Two sources, either is enough:
 * - this chat's own ledger: a committed schedule of the same post at the
 *   same instant — written, or possibly written;
 * - the Planner: a scheduled post at that instant with the same content,
 *   channels and media.
 */
async function directDuplicate(
  posts: PostService,
  deps: PostComposeDeps,
  ctx: ToolContext,
  v: Validated,
  when: Date,
): Promise<unknown> {
  const already = (row: PostRow) =>
    withReferences(
      {
        kind: 'post' as const,
        ok: false,
        alreadyScheduled: true,
        message: ALREADY_SCHEDULED,
        post: { id: row.id, status: row.status },
      },
      [postReference(row)],
    );

  const prior = await committedSchedule(deps.previews, ctx, v, when);
  if (prior?.unknown) return fail(MAYBE_ALREADY_SCHEDULED);
  if (prior?.postId) {
    const row = await posts
      .getPost(prior.postId, ctx.workspaceId)
      .catch(() => null);
    return row
      ? already(row)
      : { ...fail(ALREADY_SCHEDULED), alreadyScheduled: true };
  }

  const scheduled = await posts.getScheduledPosts(ctx.workspaceId, when, when);
  const same = scheduled.find((row) =>
    sameProposal(
      {
        content: row.content ?? '',
        channelIds: (row.targets ?? []).map((t) => String(t.channelId)),
        mediaUrls: (row.mediaItems ?? []).map((m) => m.url),
      },
      v,
    ),
  );
  return same ? already(same) : null;
}

/**
 * Write the post — after claiming the preview it commits.
 *
 * The claim comes first so one preview makes at most one post, whichever of a
 * click, an approved card or a typed "yes" gets there first. What happens to
 * the claim after depends on what is KNOWN: a service refusal (HttpException)
 * is raised before the insert, so the preview is reopened; any other throw
 * may come after the post committed (the publish queue runs after the
 * insert), so the claim is kept and the user is told to check the Planner —
 * reopening it would let a retry make a duplicate.
 */
async function write(
  posts: PostService,
  deps: PostComposeDeps,
  ctx: ToolContext,
  v: Validated,
  scheduledAt: Date | null,
  claim: Parameters<typeof claimForWrite>[3],
): Promise<PostRow | Failure> {
  const claimed = await claimForWrite(deps.previews, ctx, v, claim);
  if (!claimed.ok) return fail(claimed.message);
  try {
    const row = await posts.createPost(ctx.workspaceId, ctx.userId, {
      content: v.content,
      targetChannelIds: v.channelIds,
      mediaItems: v.mediaUrls.map((url) => ({ url, type: 'image' as const })),
      ...(scheduledAt ? { scheduledAt } : {}),
    });
    await settleClaims(deps.previews, claimed.claims, { postId: row.id });
    return row;
  } catch (err) {
    if (err instanceof HttpException) {
      await settleClaims(deps.previews, claimed.claims, 'release');
      return fail(err.message);
    }
    await settleClaims(deps.previews, claimed.claims, 'unknown');
    return fail(MAYBE_WRITTEN);
  }
}

function isFailure(value: unknown): value is Failure {
  return (value as { ok?: unknown })?.ok === false;
}

const SHARED_INPUT = {
  content: z
    .string()
    .optional()
    .describe(
      'The caption, exactly as it should be posted. Write it for the target platforms.',
    ),
  channelIds: z
    .array(z.string())
    .describe(
      'Ids of the channels to post to, from list_channels (e.g. ["12","15"]). Never platform names.',
    ),
  mediaUrls: z
    .array(z.string())
    .optional()
    .describe(
      'Public image URLs to attach (images only), e.g. from search_media, the library, or an attachment the user sent.',
    ),
};

const CONFIRMED_INPUT = z
  .boolean()
  .optional()
  .describe(
    'Leave UNSET on your first call — that call only shows the preview. Set true only when the user has explicitly told you in words, after seeing the preview, to go ahead, with the SAME arguments. Without an open preview of this exact post it is refused.',
  );

export function createPostComposeTools(
  posts: PostService,
  deps: PostComposeDeps,
  opts: { confirmBeforeSend: boolean },
): AgentToolDefinition[] {
  const { confirmBeforeSend } = opts;
  return [
    {
      name: 'create_post',
      description:
        'Compose a NEW post. The first call saves NOTHING: it shows the user a preview card (channel tabs, caption, images) with Save, Schedule and Publish buttons, and the user decides. Use it whenever the user asks you to write, draft or make a post. Resolve channel ids with list_channels first.' +
        REFERENCE_USAGE_HINT,
      inputSchema: { ...SHARED_INPUT, confirmed: CONFIRMED_INPUT },
      handler: async (args, ctx) => {
        const v = await validate(args, ctx, deps);
        if (isFailure(v)) return v;

        if (args.confirmed !== true)
          return previewResult(previewOf('draft', v));

        // A draft only, whatever else arrived: scheduling is schedule_post's
        // job and goes through its gate.
        const row = await write(posts, deps, ctx, v, null, {
          action: 'save',
          mode: 'confirm',
        });
        if (isFailure(row)) return row;
        return withReferences(
          {
            kind: 'post' as const,
            ok: true,
            action: 'drafted',
            post: { id: row.id, status: row.status },
          },
          [postReference(row)],
        );
      },
    },

    {
      name: 'schedule_post',
      description:
        'Schedule a NEW post for a future time. OUTWARD-FACING — it will publish publicly at that time. If the user said when, pass scheduledAt in THEIR words, 24-hour: "tuesday 17:00", "tomorrow 09:30", "today 18:00" for a named day (the server works out the date — never compute one yourself), or "YYYY-MM-DDTHH:mm" when they gave a calendar date. No zone: the workspace timezone is applied. Depending on the user\'s confirmation setting, a stated time either comes back as a confirm card naming the resolved day and time, or is scheduled straight away — report what the result says, and never claim it is scheduled unless the result does. If they did not say when, leave scheduledAt out and they pick it on the preview card. Never invent a time.' +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        ...SHARED_INPUT,
        scheduledAt: z
          .string()
          .optional()
          .describe(
            'When to publish, in the user\'s own clock, 24-hour: "<day> HH:mm" (day = today, tomorrow, or a weekday name) or "YYYY-MM-DDTHH:mm". Omit when the user did not say a time.',
          ),
        confirmed: CONFIRMED_INPUT,
      },
      handler: async (args, ctx) => {
        const v = await validate(args, ctx, deps);
        if (isFailure(v)) return v;

        const preview = previewOf('schedule', v);
        if (!v.when) {
          if (args.confirmed === true) {
            return fail(
              'No time was given. Ask the user when, or let them pick it on the preview card.',
            );
          }
          return previewResult(preview);
        }

        // Owner decision (2026-12-09): with confirmation OFF, a time the user
        // stated IS the go-ahead — scheduled now, no preview, no click. Any
        // open preview of the same post is closed so it cannot also fire. A
        // run committing a named preview (a click) is never "direct".
        const direct = !confirmBeforeSend && !ctx.commitPreview;

        if (!direct && args.confirmed !== true) {
          const card = confirmCard(
            `Schedule this post to ${v.channels.map((c) => c.name).join(', ')} for ${preview.scheduledAtLabel} (${v.timeZone})?${
              v.content ? `\n\n"${excerpt(v.content)}"` : ''
            }`,
            'Yes, schedule',
          );
          return {
            ...card,
            // Explicit, so it carries the RESOLVED instant. Stamped from the
            // raw arguments it would keep "tomorrow 09:00", and approving the
            // next day would re-read that as the day after.
            pendingAction: {
              tool: 'schedule_post',
              args: {
                content: v.content,
                channelIds: v.channelIds,
                mediaUrls: v.mediaUrls,
                scheduledAt: v.when.toISOString(),
              },
              yesLabel: card.questions[0].options[0],
            },
            // The card the user can still change the time on. Rides on the
            // confirm card so the stated time is BOTH confirmable as-is and
            // pre-filled on the picker.
            postPreview: storedPreview(preview),
          };
        }

        if (direct) {
          const duplicate = await directDuplicate(posts, deps, ctx, v, v.when);
          if (duplicate) return duplicate;
        }

        const row = await write(posts, deps, ctx, v, v.when, {
          action: 'schedule',
          mode: direct ? 'direct' : 'confirm',
          // A typed "yes" commits the preview showing THIS time, no other.
          at: v.when,
        });
        if (isFailure(row)) return row;
        return withReferences(
          {
            kind: 'post' as const,
            ok: true,
            action: 'scheduled',
            post: { id: row.id, status: row.status },
            scheduledAt: v.when.toISOString(),
            localTime: preview.scheduledAtLabel,
            timeZone: v.timeZone,
          },
          [postReference(row)],
        );
      },
    },
  ];
}
