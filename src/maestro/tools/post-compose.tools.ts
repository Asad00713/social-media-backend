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

/**
 * Composing a NEW post from chat: `create_post` (a draft) and `schedule_post`.
 *
 * Both are propose-then-commit. The first call writes nothing — it validates
 * the post and returns a preview card (see post-preview.ts) for the user to
 * Save, Schedule or Publish. A post is written only on a call carrying
 * `confirmed:true`, which comes from the user's click on the card, from their
 * "Yes" on a confirm card, or from the user telling the agent in words.
 *
 * That holds whatever the "confirm before sending" setting says. The setting
 * decides whether a Yes/No card stands between the user's click and a
 * scheduled post (the same gate `publish_post` uses); it never lets the
 * model's FIRST call put a post on the calendar the user has not seen.
 *
 * Every write goes through PostService.createPost — the same path as the REST
 * route — so channel validation, the queue ceiling, the approval policy and
 * the publish job are all the service's, not re-implemented here.
 */

/** What the compose tools need beyond PostService. */
export interface PostComposeDeps {
  channels: Pick<ChannelService, 'getWorkspaceChannels'>;
  workspaces: Pick<WorkspaceService, 'findDetail'>;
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
  'A preview card is now showing the user this post with Save, Schedule and Publish buttons. NOTHING has been saved, scheduled or published yet — never say it has. STOP and end your turn with one short line inviting them to review it; do not repeat the caption. The card commits it when they click. If they answer in words instead: "save it" → call create_post again with the SAME arguments plus confirmed:true; "schedule it for <time>" → call schedule_post with the same arguments and that scheduledAt; "publish it now" → save it with create_post (confirmed:true), then call publish_post with the new post id. On a plain-text channel with no card, show the caption in your reply and ask which of the three they want.';

function previewResult(preview: PostPreview): PostPreviewResult {
  return {
    kind: POST_PREVIEW_KIND,
    ok: true,
    ...storedPreview(preview),
    instruction: PREVIEW_INSTRUCTION,
  };
}

/** A service refusal is a result the model can relay; anything else is a fault. */
function refusalMessage(err: unknown): string | null {
  return err instanceof HttpException ? err.message : null;
}

async function write(
  posts: PostService,
  ctx: ToolContext,
  v: Validated,
  scheduledAt: Date | null,
): Promise<PostRow | Failure> {
  try {
    return await posts.createPost(ctx.workspaceId, ctx.userId, {
      content: v.content,
      targetChannelIds: v.channelIds,
      mediaItems: v.mediaUrls.map((url) => ({ url, type: 'image' as const })),
      ...(scheduledAt ? { scheduledAt } : {}),
    });
  } catch (err) {
    const message = refusalMessage(err);
    if (message === null) throw err;
    return fail(message);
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
    'Leave UNSET on your first call — that call only shows the preview. Set true only when the user has explicitly told you, after seeing the preview, to go ahead.',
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
        const row = await write(posts, ctx, v, null);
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
        'Schedule a NEW post for a future time. OUTWARD-FACING — it will publish publicly at that time. If the user said when, pass scheduledAt in THEIR words, 24-hour: "tuesday 17:00", "tomorrow 09:30", "today 18:00" for a named day (the server works out the date — never compute one yourself), or "YYYY-MM-DDTHH:mm" when they gave a calendar date. No zone: the workspace timezone is applied. The user then confirms the resolved day and time. If they did not say when, leave scheduledAt out and they pick it on the preview card. Never invent a time. The first call writes nothing.' +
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

        if (args.confirmed !== true) {
          // Propose first, always. The setting only decides whether a Yes/No
          // card stands in front of the commit; with it off, the card's own
          // Schedule button is the user's go-ahead.
          if (!confirmBeforeSend) return previewResult(preview);
          const names = v.channels.map((c) => c.name).join(', ');
          return {
            ...confirmCard(
              `Schedule this post to ${names} for ${preview.scheduledAtLabel} (${v.timeZone})?${
                v.content ? `\n\n"${excerpt(v.content)}"` : ''
              }`,
              'Yes, schedule',
            ),
            // The card the user can still change the time on. Rides on the
            // confirm card so the stated time is BOTH confirmable as-is and
            // pre-filled on the picker.
            postPreview: storedPreview(preview),
          };
        }

        const row = await write(posts, ctx, v, v.when);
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
