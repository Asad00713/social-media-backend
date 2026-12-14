import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { LONG_LIVED_TOKEN_SECONDS } from '../lib/long-lived-token';

export interface ThreadsUser {
  id: string;
  username: string;
  name: string | null;
  profilePictureUrl: string | null;
  biography: string | null;
  threadsProfileUrl: string | null;
}

export interface ThreadsPost {
  id: string;
  text: string | null;
  mediaType: 'TEXT' | 'IMAGE' | 'VIDEO' | 'CAROUSEL';
  mediaUrl: string | null;
  permalink: string;
  timestamp: string;
  shortcode: string | null;
  isQuotePost: boolean;
  children?: ThreadsPost[];
}

export interface ThreadsConversationEntry {
  id: string;
  text: string | null;
  timestamp: string;
  permalink: string | null;
  /** Parent reply id (or null if direct child of root). */
  repliedToId: string | null;
  authorId: string | null;
  authorUsername: string | null;
  shortcode: string | null;
  likeCount: number;
}

export interface ThreadsInsights {
  views: number;
  likes: number;
  replies: number;
  reposts: number;
  quotes: number;
}

export interface ThreadsMention {
  id: string;
  text: string | null;
  authorUsername: string | null;
  permalink: string | null;
  timestamp: string;
  mediaType: string | null;
}

/**
 * The post-level settings Threads takes on the container-create call.
 *
 * Field names and values are from Meta's own publishing reference, not
 * from our composer's vocabulary:
 * - `reply_control`: everyone | accounts_you_follow | mentioned_only |
 *   parent_post_author_only | followers_only
 * - `topic_tag`: one per post; periods and ampersands are rejected
 * - `is_spoiler_media`: blurs the media until tapped
 * - `enable_reply_approvals`: replies stay hidden until the author approves
 * - `poll_attachment`: 2-4 options, each 1-25 characters
 *
 * `poll_attachment` is **text-only**. Meta: "Polls can only be attached to
 * text-only posts." So only `createTextThread` accepts it, and the other
 * three take this type without the poll.
 */
export interface ThreadsPostSettings {
  replyControl?:
    | 'everyone'
    | 'accounts_you_follow'
    | 'mentioned_only'
    | 'parent_post_author_only'
    | 'followers_only';
  topicTag?: string;
  isSpoilerMedia?: boolean;
  enableReplyApprovals?: boolean;
  locationId?: string;
  /**
   * `quote_post_id` — "the ID of the post being quoted" (stated,
   * developers.facebook.com/documentation/threads/posts/quote-posts).
   */
  quotePostId?: string;
  /**
   * `allowlisted_country_codes` — "A string list of valid ISO 3166-1
   * alpha-2 country codes" (stated, .../threads/posts/geo-gating). Sent
   * comma-joined, the shape of Meta's own example (`US,CA`).
   */
  allowlistedCountryCodes?: string[];
}

/**
 * How many pages of the account's own posts a quote link is looked up in,
 * 100 posts a page. DECISION (reversible here): 3 — the last ~300 posts.
 * The lookup costs one request a page, and a post older than that is
 * rarely the one being quoted.
 */
export const THREADS_QUOTE_LOOKUP_PAGES = 3;

/**
 * The shortcode in a Threads post link (threads.com or threads.net, with
 * or without `www.`), or null. Kept identical to the composer's
 * `isThreadsPostLink` (lib/threads-more-settings.ts).
 */
export function parseThreadsPostLink(link: string): string | null {
  const match =
    /^https?:\/\/(?:www\.)?threads\.(?:com|net)\/@[^/?#\s]+\/post\/([A-Za-z0-9_-]+)\/?(?:[?#]\S*)?$/i.exec(
      link.trim(),
    );
  return match ? match[1] : null;
}

/**
 * What an image or video container takes on top of the post's settings.
 *
 * `alt_text` - "(For images and videos only.) The accessibility text label
 * or description for an image or video" (Threads posts reference and
 * developers.facebook.com/docs/threads/posts/accessibility; max 1,000
 * characters). Never on a text container: "This feature isn't available
 * for text-only posts", so only the image, video and carousel-item creates
 * read it.
 */
export interface ThreadsMediaSettings extends ThreadsPostSettings {
  altText?: string;
}

/** Threads' cap on `alt_text` (posts reference: "maximum length ... 1,000"). */
export const THREADS_ALT_TEXT_MAX_CHARS = 1000;

/** Writes `alt_text` when there is some. */
function applyAltText(
  body: Record<string, string>,
  altText: string | undefined,
): void {
  const text = altText?.trim();
  if (text) body.alt_text = text;
}

/** A poll, which rides a text container only. */
export interface ThreadsPoll {
  optionA: string;
  optionB: string;
  optionC?: string;
  optionD?: string;
}

/**
 * Writes the settings into a container body, under the names Threads uses.
 *
 * Only values that were set are written. The container-create call is a
 * form POST, so every value has to reach it as a string — a raw boolean
 * would arrive as the text "undefined" for an unset field rather than
 * being left out, and `poll_attachment` has to be JSON-encoded because it
 * is the one structured parameter here.
 */
function applySettings(
  body: Record<string, string>,
  settings?: ThreadsPostSettings,
): void {
  if (!settings) return;
  if (settings.replyControl) body.reply_control = settings.replyControl;
  if (settings.topicTag) body.topic_tag = settings.topicTag;
  if (settings.locationId) body.location_id = settings.locationId;
  // Sent only when true: absent already means "not a spoiler" / "no
  // approvals", and these are claims about the post.
  if (settings.isSpoilerMedia) body.is_spoiler_media = 'true';
  if (settings.enableReplyApprovals) body.enable_reply_approvals = 'true';
  if (settings.quotePostId) body.quote_post_id = settings.quotePostId;
  if (settings.allowlistedCountryCodes?.length) {
    body.allowlisted_country_codes = settings.allowlistedCountryCodes.join(',');
  }
}

/**
 * The token endpoints live at the graph ROOT, not under `/v1.0` like the
 * posting endpoints, so they need their own base. Both `graph.threads.net`
 * (used by our OAuth config) and `graph.threads.com` (named in current docs)
 * answer `th_refresh_token` identically; this keeps the host the rest of the
 * file already uses so there is one Threads host to change, not two.
 */
const THREADS_GRAPH_HOST = 'https://graph.threads.net';

/** How long to wait for a container, and how often to look. */
export interface ThreadsContainerWait {
  /** Before the first status check: nothing is ever ready at 0ms. */
  initialDelayMs: number;
  /** Between status checks. */
  intervalMs: number;
  /** The whole wait, from the first sleep to giving up. */
  capMs: number;
}

/**
 * Images, the carousel parent, and a carousel of images only.
 *
 * Meta's posts guide says to "wait about 30 seconds before publishing a
 * Threads media container"; polling the status instead lets a typical
 * image go out as soon as it is FINISHED (usually the first or second
 * check, 1-3s) rather than always 30s. A check every 2s is at most 30 calls
 * for one container, which is nothing next to the per-user call budget.
 * The cap is twice Meta's 30s: an image still IN_PROGRESS after a minute is
 * stuck, not slow. It is also what keeps "Publish now" safe: that runs
 * inside the HTTP request (see `waitForContainers`).
 */
export const THREADS_IMAGE_WAIT: ThreadsContainerWait = {
  initialDelayMs: 1_000,
  intervalMs: 2_000,
  capMs: 60_000,
};

/**
 * Videos, and a carousel with a video in it. Video takes longer to
 * process, so checks start later and come less often. Meta's troubleshooting
 * page recommends checking "once per minute, for no more than 5 minutes",
 * but 5 minutes cannot fit: "Publish now" runs inside the HTTP request, and
 * Railway closes a request after 5 minutes with no data sent. 2 minutes is
 * double the ~60s this service waited before, with room left for the other
 * channels of the same post.
 */
export const THREADS_VIDEO_WAIT: ThreadsContainerWait = {
  initialDelayMs: 3_000,
  intervalMs: 5_000,
  capMs: 120_000,
};

/**
 * A publish that still answers "does not exist" (a media container already
 * FINISHED, or a text one, which has no status to wait on) is retried once,
 * after this long. 5s is two and a half image poll intervals:
 * long enough for Meta's side to catch up, short enough for the request.
 */
export const THREADS_PUBLISH_RETRY_DELAY_MS = 5_000;

/** One status call never holds the publish for longer than this. */
const THREADS_STATUS_CALL_TIMEOUT_MS = 10_000;

/** The statuses a container can be published from (or already was). */
type ReadyStatus = 'FINISHED' | 'PUBLISHED';

/** The error half of a Graph API answer. */
interface MetaErrorBody {
  error?: { message?: string; code?: number };
}

/**
 * Threads' answer for a container it cannot see yet: "The requested
 * resource does not exist" (production, 2026-12-14), or the same thing in
 * other words. Matched on the words only: "does not have permission" is
 * not one of them.
 */
function isNotReadyError(body: unknown): boolean {
  const message = (body as MetaErrorBody | undefined)?.error?.message ?? '';
  return /does not exist|is not available|not ready/i.test(message);
}

/**
 * Meta's own error message from a failed token call, for the log and the
 * thrown error. Only the parsed `error.message` (or a short plain body) is
 * used: never the request, whose URL carries the token and the app secret.
 */
async function metaErrorMessage(response: Response): Promise<string> {
  const body = await response.text().catch(() => '');
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } };
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // not JSON; fall through
  }
  return body && body.length < 200 ? body : 'unknown error';
}

@Injectable()
export class ThreadsService {
  private readonly logger = new Logger(ThreadsService.name);
  private readonly graphApiUrl = 'https://graph.threads.net/v1.0';

  /**
   * Get Threads user profile
   * Requires user access token with threads_basic scope
   */
  async getUserProfile(accessToken: string): Promise<ThreadsUser> {
    const url = new URL(`${this.graphApiUrl}/me`);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set(
      'fields',
      'id,username,name,threads_profile_picture_url,threads_biography',
    );

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to fetch Threads user profile:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch Threads profile',
      );
    }

    const data = await response.json();

    return {
      id: data.id,
      username: data.username,
      name: data.name || null,
      profilePictureUrl: data.threads_profile_picture_url || null,
      biography: data.threads_biography || null,
      threadsProfileUrl: data.username
        ? `https://www.threads.net/@${data.username}`
        : null,
    };
  }

  /**
   * Get user's Threads posts
   */
  async getUserThreads(
    accessToken: string,
    userId: string = 'me',
    limit: number = 25,
    after?: string,
  ): Promise<{ posts: ThreadsPost[]; nextCursor: string | null }> {
    const url = new URL(`${this.graphApiUrl}/${userId}/threads`);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set(
      'fields',
      'id,text,media_type,media_url,permalink,timestamp,shortcode,is_quote_post',
    );
    url.searchParams.set('limit', limit.toString());

    if (after) {
      url.searchParams.set('after', after);
    }

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to fetch Threads posts:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch Threads posts',
      );
    }

    const data = await response.json();

    return {
      posts: (data.data || []).map((post: any) => ({
        id: post.id,
        text: post.text || null,
        mediaType: post.media_type,
        mediaUrl: post.media_url || null,
        permalink: post.permalink,
        timestamp: post.timestamp,
        shortcode: post.shortcode || null,
        isQuotePost: post.is_quote_post || false,
      })),
      nextCursor: data.paging?.cursors?.after || null,
    };
  }

  /**
   * The media id of one of the account's OWN posts, from its link.
   *
   * The Threads API has no documented way to turn a post link into the id
   * `quote_post_id` takes — GET /{media-id} needs the id already, and
   * keyword search does not take a URL. What it does document is the
   * account's own posts (GET /{user-id}/threads) with a `shortcode` field,
   * so the link's shortcode is matched there. Someone else's post cannot
   * be found this way, and the error says so.
   */
  async findOwnPostByLink(
    accessToken: string,
    userId: string,
    link: string,
  ): Promise<string> {
    const shortcode = parseThreadsPostLink(link);
    if (!shortcode) {
      throw new Error(`"${link}" is not a link to a Threads post`);
    }
    let cursor: string | undefined;
    for (let page = 0; page < THREADS_QUOTE_LOOKUP_PAGES; page++) {
      const { posts, nextCursor } = await this.getUserThreads(
        accessToken,
        userId,
        100,
        cursor,
      );
      const match = posts.find((p) => p.shortcode === shortcode);
      if (match) return match.id;
      if (!nextCursor) break;
      cursor = nextCursor;
    }
    throw new Error(
      'The post to quote was not found among your recent Threads posts — only your own posts can be quoted by link',
    );
  }

  /**
   * Create a text-only thread
   */
  async createTextThread(
    accessToken: string,
    userId: string,
    text: string,
    replyToId?: string,
    settings?: ThreadsPostSettings & { poll?: ThreadsPoll },
  ): Promise<{ postId: string }> {
    // Step 1: Create media container
    const containerUrl = new URL(`${this.graphApiUrl}/${userId}/threads`);

    const containerBody: Record<string, string> = {
      access_token: accessToken,
      media_type: 'TEXT',
      text: text,
    };

    if (replyToId) {
      containerBody.reply_to_id = replyToId;
    }

    applySettings(containerBody, settings);

    // The one structured parameter: a JSON object, and text-only by Meta's
    // own rule, which is why no other container type accepts it.
    if (settings?.poll) {
      const poll: Record<string, string> = {
        option_a: settings.poll.optionA,
        option_b: settings.poll.optionB,
      };
      if (settings.poll.optionC) poll.option_c = settings.poll.optionC;
      if (settings.poll.optionD) poll.option_d = settings.poll.optionD;
      containerBody.poll_attachment = JSON.stringify(poll);
    }

    const containerResponse = await fetch(containerUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(containerBody),
    });

    if (!containerResponse.ok) {
      const error = await containerResponse.json();
      this.logger.error('Failed to create Threads container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create thread',
      );
    }

    const containerData = await containerResponse.json();
    const creationId = containerData.id;

    // Step 2: Publish the thread
    return await this.publishThread(userId, accessToken, creationId);
  }

  /**
   * Create an image thread
   */
  async createImageThread(
    accessToken: string,
    userId: string,
    imageUrl: string,
    text?: string,
    replyToId?: string,
    settings?: ThreadsMediaSettings,
  ): Promise<{ postId: string }> {
    // Step 1: Create media container
    const containerUrl = new URL(`${this.graphApiUrl}/${userId}/threads`);

    const containerBody: Record<string, string> = {
      access_token: accessToken,
      media_type: 'IMAGE',
      image_url: imageUrl,
    };

    if (text) {
      containerBody.text = text;
    }

    if (replyToId) {
      containerBody.reply_to_id = replyToId;
    }

    applySettings(containerBody, settings);
    applyAltText(containerBody, settings?.altText);

    const containerResponse = await fetch(containerUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(containerBody),
    });

    if (!containerResponse.ok) {
      const error = await containerResponse.json();
      this.logger.error('Failed to create Threads image container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create image thread',
      );
    }

    const { id: creationId } = (await containerResponse.json()) as {
      id: string;
    };

    // Step 2: wait for Threads to process the image, then publish. Meta:
    // "Wait about 30 seconds before publishing a Threads media container".
    // Published at once, a fresh container answered "The requested
    // resource does not exist" (production, 2026-12-14).
    const status = await this.waitForContainer(
      creationId,
      accessToken,
      THREADS_IMAGE_WAIT,
    );
    return await this.publishThread(
      userId,
      accessToken,
      creationId,
      status === 'PUBLISHED',
    );
  }

  /**
   * Create a video thread
   */
  async createVideoThread(
    accessToken: string,
    userId: string,
    videoUrl: string,
    text?: string,
    replyToId?: string,
    settings?: ThreadsMediaSettings,
  ): Promise<{ postId: string }> {
    // Step 1: Create media container
    const containerUrl = new URL(`${this.graphApiUrl}/${userId}/threads`);

    const containerBody: Record<string, string> = {
      access_token: accessToken,
      media_type: 'VIDEO',
      video_url: videoUrl,
    };

    if (text) {
      containerBody.text = text;
    }

    if (replyToId) {
      containerBody.reply_to_id = replyToId;
    }

    applySettings(containerBody, settings);
    applyAltText(containerBody, settings?.altText);

    const containerResponse = await fetch(containerUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(containerBody),
    });

    if (!containerResponse.ok) {
      const error = await containerResponse.json();
      this.logger.error('Failed to create Threads video container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create video thread',
      );
    }

    const { id: creationId } = (await containerResponse.json()) as {
      id: string;
    };

    // Step 2: wait for Threads to process the video, then publish
    const status = await this.waitForContainer(
      creationId,
      accessToken,
      THREADS_VIDEO_WAIT,
    );
    return await this.publishThread(
      userId,
      accessToken,
      creationId,
      status === 'PUBLISHED',
    );
  }

  /**
   * Create a carousel thread (multiple images/videos)
   */
  async createCarouselThread(
    accessToken: string,
    userId: string,
    mediaItems: Array<{
      type: 'IMAGE' | 'VIDEO';
      url: string;
      altText?: string;
    }>,
    text?: string,
    replyToId?: string,
    settings?: ThreadsPostSettings,
  ): Promise<{ postId: string }> {
    // "up to 20 images, videos, or a mix" (Threads API, Posts).
    if (mediaItems.length < 2 || mediaItems.length > 20) {
      throw new BadRequestException(
        'Carousel threads require between 2 and 20 media items',
      );
    }

    // Step 1: Create containers for each media item
    const childContainerIds: string[] = [];

    for (const item of mediaItems) {
      const containerUrl = new URL(`${this.graphApiUrl}/${userId}/threads`);

      const containerBody: Record<string, string> = {
        access_token: accessToken,
        is_carousel_item: 'true',
      };

      if (item.type === 'IMAGE') {
        containerBody.media_type = 'IMAGE';
        containerBody.image_url = item.url;
      } else {
        containerBody.media_type = 'VIDEO';
        containerBody.video_url = item.url;
      }
      // Each slide's own description (the accessibility page: alt text works
      // "on image, video, and carousel posts").
      applyAltText(containerBody, item.altText);

      const containerResponse = await fetch(containerUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(containerBody),
      });

      if (!containerResponse.ok) {
        const error = await containerResponse.json();
        this.logger.error('Failed to create carousel item container:', error);
        throw new BadRequestException(
          error.error?.message || 'Failed to create carousel item',
        );
      }

      const containerData = await containerResponse.json();
      childContainerIds.push(containerData.id);
    }

    // Every item FINISHED before the parent names it: images as well as
    // videos. One cap for all of them, on the video schedule if any item is
    // a video.
    await this.waitForContainers(
      childContainerIds,
      accessToken,
      mediaItems.some((item) => item.type === 'VIDEO')
        ? THREADS_VIDEO_WAIT
        : THREADS_IMAGE_WAIT,
    );

    // Step 2: Create carousel container
    const carouselUrl = new URL(`${this.graphApiUrl}/${userId}/threads`);

    const carouselBody: Record<string, string> = {
      access_token: accessToken,
      media_type: 'CAROUSEL',
      children: childContainerIds.join(','),
    };

    if (text) {
      carouselBody.text = text;
    }

    if (replyToId) {
      carouselBody.reply_to_id = replyToId;
    }

    // The PARENT container only. An item container carries just its own
    // media; post-level settings belong to the post, and `is_spoiler_media`
    // on the parent blurs every slide — which is what the composer's one
    // toggle means.
    applySettings(carouselBody, settings);

    const carouselResponse = await fetch(carouselUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(carouselBody),
    });

    if (!carouselResponse.ok) {
      const error = await carouselResponse.json();
      this.logger.error('Failed to create carousel container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create carousel thread',
      );
    }

    const carouselData = (await carouselResponse.json()) as { id: string };

    // Step 3: wait for the parent itself (its items are processed, so this
    // is the short schedule), then publish the carousel
    const status = await this.waitForContainer(
      carouselData.id,
      accessToken,
      THREADS_IMAGE_WAIT,
    );
    return await this.publishThread(
      userId,
      accessToken,
      carouselData.id,
      status === 'PUBLISHED',
    );
  }

  /**
   * Waits until every container is ready to publish, under ONE cap for all
   * of them (a carousel's items share it, so 20 items cannot wait 20 caps).
   * Resolves with each container's status: FINISHED or PUBLISHED.
   *
   * The statuses are Meta's (troubleshooting page, GET
   * /{container-id}?fields=status,error_message): IN_PROGRESS waits;
   * FINISHED is "ready to be published"; ERROR fails with Threads' own
   * `error_message`; EXPIRED ("not published within 24 hours") fails;
   * PUBLISHED means it is live already.
   *
   * The cap is counted twice, in time slept and on the clock, so slow
   * status calls cannot stretch it: "Publish now" runs this inside the HTTP
   * request (PublishOrchestratorService.publishInline), and Railway closes a
   * request after 5 minutes with no data sent.
   */
  private async waitForContainers(
    containerIds: string[],
    accessToken: string,
    wait: ThreadsContainerWait,
  ): Promise<Map<string, ReadyStatus>> {
    const ready = new Map<string, ReadyStatus>();
    let pending = [...containerIds];
    const deadline = Date.now() + wait.capMs;
    let waited = 0;
    let delay = wait.initialDelayMs;
    let lastNote: string | undefined;

    while (waited + delay <= wait.capMs && Date.now() + delay <= deadline) {
      await this.sleep(delay);
      waited += delay;
      delay = wait.intervalMs;

      const reads = await Promise.all(
        pending.map(async (id) => ({
          id,
          read: await this.readContainerStatus(id, accessToken),
        })),
      );
      for (const { id, read } of reads) {
        if (read.status === 'FINISHED' || read.status === 'PUBLISHED') {
          ready.set(id, read.status);
        } else if (read.status === 'ERROR') {
          this.logger.error(
            `Threads container ${id} failed: ${read.errorMessage ?? 'no reason given'}`,
          );
          throw new BadRequestException(
            `Threads could not process the media (${read.errorMessage ?? 'no reason given'}), so the post was not published`,
          );
        } else if (read.status === 'EXPIRED') {
          throw new BadRequestException(
            'The Threads media container expired before it was published (containers last 24 hours). Publish the post again.',
          );
        } else if (read.note) {
          lastNote = read.note;
        }
      }
      pending = pending.filter((id) => !ready.has(id));
      if (pending.length === 0) return ready;
    }

    this.logger.warn(
      `Threads containers ${pending.join(',')} not FINISHED after ${waited}ms${lastNote ? ` (last answer: ${lastNote})` : ''}`,
    );
    throw new BadRequestException(
      `Threads was still processing the media after ${Math.round(wait.capMs / 1000)} seconds, so the post was not published. Try publishing it again.`,
    );
  }

  /** Waits for one container; see `waitForContainers`. */
  private async waitForContainer(
    containerId: string,
    accessToken: string,
    wait: ThreadsContainerWait,
  ): Promise<ReadyStatus> {
    const ready = await this.waitForContainers(
      [containerId],
      accessToken,
      wait,
    );
    return ready.get(containerId)!;
  }

  /**
   * One status read. `status: null` means "no answer yet, look again": a
   * status call that timed out or dropped, or a just-created container
   * Threads cannot read yet. Any other error from Meta fails at once, so a
   * dead token does not wait out the whole cap.
   */
  private async readContainerStatus(
    containerId: string,
    accessToken: string,
  ): Promise<{ status: string | null; errorMessage?: string; note?: string }> {
    const url = new URL(`${this.graphApiUrl}/${containerId}`);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('fields', 'status,error_message');

    let response: Response;
    try {
      response = await fetch(url.toString(), {
        signal: AbortSignal.timeout(THREADS_STATUS_CALL_TIMEOUT_MS),
      });
    } catch (err) {
      return {
        status: null,
        note: err instanceof Error ? err.message : String(err),
      };
    }

    const data = (await response.json().catch(() => ({}))) as {
      status?: string;
      error_message?: string;
    } & MetaErrorBody;

    if (!response.ok) {
      if (isNotReadyError(data)) {
        return { status: null, note: data.error?.message };
      }
      this.logger.error(
        `Failed to read Threads container ${containerId} status: ${data.error?.message ?? response.status}`,
      );
      throw new BadRequestException(
        data.error?.message || 'Failed to read the Threads container status',
      );
    }
    return {
      status: data.status ?? null,
      errorMessage: data.error_message,
    };
  }

  /**
   * Every wait in this service. A real timer, so jest's fake timers drive
   * it; a spec can also replace it to run without waiting.
   */
  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Publishes a container. A media container is waited for first (see
   * `waitForContainers`); `alreadyPublished` is its PUBLISHED status.
   *
   * Safety net: a publish that answers "does not exist" / not ready is
   * retried ONCE, after THREADS_PUBLISH_RETRY_DELAY_MS. That is the answer
   * production got on 2026-12-14 for an image published at once. A text
   * container has no status to wait on, so for it this is the only guard.
   *
   * PUBLISHED: Meta's troubleshooting page ("Publishing does not return a
   * media ID") says publishing the same `creation_id` again "doesn't publish
   * it again. Instead, it returns the ID of the existing post." The status
   * call does not return the post's id, so that one call is how the id is
   * read; it is never retried.
   */
  private async publishThread(
    userId: string,
    accessToken: string,
    creationId: string,
    alreadyPublished = false,
  ): Promise<{ postId: string }> {
    const first = await this.postPublish(userId, accessToken, creationId);
    if (first.ok) return { postId: first.id };

    if (alreadyPublished || !isNotReadyError(first.body)) {
      this.logger.error('Failed to publish thread:', first.body);
      throw new BadRequestException(
        first.body.error?.message || 'Failed to publish thread',
      );
    }

    this.logger.warn(
      `Threads container ${creationId} not ready to publish (${first.body.error?.message}); retrying once in ${THREADS_PUBLISH_RETRY_DELAY_MS}ms`,
    );
    await this.sleep(THREADS_PUBLISH_RETRY_DELAY_MS);

    const second = await this.postPublish(userId, accessToken, creationId);
    if (second.ok) return { postId: second.id };

    this.logger.error('Failed to publish thread on retry:', second.body);
    const message = second.body.error?.message || 'Failed to publish thread';
    throw new BadRequestException(
      isNotReadyError(second.body)
        ? `Threads was not ready to publish the post, even after a retry (Threads said: "${message}"). Try publishing it again.`
        : message,
    );
  }

  /** One POST /{user}/threads_publish. */
  private async postPublish(
    userId: string,
    accessToken: string,
    creationId: string,
  ): Promise<{ ok: true; id: string } | { ok: false; body: MetaErrorBody }> {
    const publishUrl = new URL(`${this.graphApiUrl}/${userId}/threads_publish`);

    const publishResponse = await fetch(publishUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_token: accessToken,
        creation_id: creationId,
      }),
    });

    const body: unknown = await publishResponse.json().catch(() => ({}));
    if (!publishResponse.ok) return { ok: false, body: body as MetaErrorBody };
    return { ok: true, id: (body as { id: string }).id };
  }

  /**
   * Get thread post insights
   */
  async getThreadInsights(
    accessToken: string,
    threadId: string,
  ): Promise<ThreadsInsights> {
    const url = new URL(`${this.graphApiUrl}/${threadId}/insights`);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('metric', 'views,likes,replies,reposts,quotes');

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to fetch thread insights:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch thread insights',
      );
    }

    const data = await response.json();
    const insights: ThreadsInsights = {
      views: 0,
      likes: 0,
      replies: 0,
      reposts: 0,
      quotes: 0,
    };

    for (const metric of data.data || []) {
      const value = metric.values?.[0]?.value || 0;
      switch (metric.name) {
        case 'views':
          insights.views = value;
          break;
        case 'likes':
          insights.likes = value;
          break;
        case 'replies':
          insights.replies = value;
          break;
        case 'reposts':
          insights.reposts = value;
          break;
        case 'quotes':
          insights.quotes = value;
          break;
      }
    }

    return insights;
  }

  /**
   * Delete a thread
   */
  async deleteThread(accessToken: string, threadId: string): Promise<boolean> {
    const url = new URL(`${this.graphApiUrl}/${threadId}`);
    url.searchParams.set('access_token', accessToken);

    const response = await fetch(url.toString(), {
      method: 'DELETE',
    });

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to delete thread:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to delete thread',
      );
    }

    const data = await response.json();
    return data.success === true;
  }

  /**
   * Get replies to a thread
   */
  async getThreadReplies(
    accessToken: string,
    threadId: string,
    limit: number = 25,
    after?: string,
  ): Promise<{ replies: ThreadsPost[]; nextCursor: string | null }> {
    const url = new URL(`${this.graphApiUrl}/${threadId}/replies`);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set(
      'fields',
      'id,text,media_type,media_url,permalink,timestamp,shortcode',
    );
    url.searchParams.set('limit', limit.toString());

    if (after) {
      url.searchParams.set('after', after);
    }

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to fetch thread replies:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch thread replies',
      );
    }

    const data = await response.json();

    return {
      replies: (data.data || []).map((reply: any) => ({
        id: reply.id,
        text: reply.text || null,
        mediaType: reply.media_type,
        mediaUrl: reply.media_url || null,
        permalink: reply.permalink,
        timestamp: reply.timestamp,
        shortcode: reply.shortcode || null,
        isQuotePost: false,
      })),
      nextCursor: data.paging?.cursors?.after || null,
    };
  }

  /**
   * Fetch the full conversation under a thread (post + all descendants flat).
   * Uses `conversation` endpoint with extended fields so we can reconstruct
   * nested threading + identify who wrote each reply.
   *
   * `replied_to{id}` lets us pick the parent of each reply (flat → tree).
   * `from{id,username}` lets us flag fromMe.
   */
  async getThreadConversation(
    accessToken: string,
    threadId: string,
  ): Promise<ThreadsConversationEntry[]> {
    const out: ThreadsConversationEntry[] = [];
    let after: string | undefined;

    for (let page = 0; page < 5; page++) {
      const url = new URL(`${this.graphApiUrl}/${threadId}/conversation`);
      url.searchParams.set('access_token', accessToken);
      // Threads reply objects expose the author as a FLAT `username` field —
      // NOT a nested `from{id,username}` object (that IG/FB syntax returns null
      // on Threads, which mislabels every reply). `username` is only returned
      // for PUBLIC repliers and our own account (private repliers omit it).
      url.searchParams.set(
        'fields',
        'id,text,timestamp,permalink,username,replied_to{id},shortcode,like_count',
      );
      url.searchParams.set('limit', '100');
      if (after) url.searchParams.set('after', after);

      const res = await fetch(url.toString());
      if (!res.ok) {
        const err = await res.json();
        this.logger.error('Failed to fetch Threads conversation:', err);
        throw new BadRequestException(
          err.error?.message || 'Failed to fetch Threads conversation',
        );
      }
      const data = await res.json();
      if (data.data?.length) {
        for (const entry of data.data) {
          out.push({
            id: entry.id,
            text: entry.text ?? null,
            timestamp: entry.timestamp,
            permalink: entry.permalink ?? null,
            repliedToId: entry.replied_to?.id ?? null,
            authorId: entry.from?.id ?? null,
            authorUsername: entry.username ?? entry.from?.username ?? null,
            shortcode: entry.shortcode ?? null,
            likeCount: entry.like_count ?? 0,
          });
        }
      }
      after = data.paging?.cursors?.after;
      if (!after) break;
    }

    return out;
  }

  /**
   * Posts that @mention the connected account. Requires `threads_manage_mentions`.
   * Returns [] on permission errors so channels connected before the scope was
   * added degrade gracefully instead of failing the whole poll.
   */
  async getMentions(
    accessToken: string,
    userId: string,
    since?: Date,
  ): Promise<ThreadsMention[]> {
    const url = new URL(`${this.graphApiUrl}/${userId}/mentions`);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set(
      'fields',
      'id,text,username,permalink,timestamp,media_type',
    );
    // API lower bound is 2023-07-05 (1688540400); never send anything earlier.
    if (since) {
      const sinceSec = Math.max(Math.floor(since.getTime() / 1000), 1688540400);
      url.searchParams.set('since', String(sinceSec));
    }

    const response = await fetch(url.toString());
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      this.logger.warn(
        `getMentions failed (userId=${userId}): ${error.error?.message ?? response.status}`,
      );
      return [];
    }

    const body = await response.json();
    const data: any[] = Array.isArray(body.data) ? body.data : [];
    return data.map((m) => ({
      id: String(m.id),
      text: m.text ?? null,
      authorUsername: m.username ?? null,
      permalink: m.permalink ?? null,
      timestamp: m.timestamp,
      mediaType: m.media_type ?? null,
    }));
  }

  /**
   * Hide (or unhide) a reply on one of our posts. Requires
   * `threads_manage_replies`. Hiding auto-hides all nested replies.
   */
  async manageReply(
    accessToken: string,
    replyId: string,
    hide: boolean,
  ): Promise<void> {
    const url = new URL(`${this.graphApiUrl}/${replyId}/manage_reply`);
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: accessToken, hide }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      this.logger.error('manageReply failed:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to hide/unhide reply',
      );
    }
  }

  /**
   * Renew a long-lived token for another 60 days.
   *
   * Threads has no OAuth2 refresh token: the 60-day access token is handed
   * back to Meta under `grant_type=th_refresh_token` and a NEW token comes
   * out. Neither client id nor secret is sent — the token itself is the
   * credential. Verified against the live endpoint, which answers this exact
   * shape.
   *
   * Meta requires the token to be at least 24 hours old and not yet expired;
   * an expired one cannot be renewed at all and needs the user to reconnect.
   * `shouldRenew` in `lib/long-lived-token.ts` covers both before we call:
   * it skips expired tokens, and a 60-day token inside its renewal window is
   * always well past 24 hours old.
   */
  async refreshLongLivedToken(longLivedToken: string): Promise<{
    accessToken: string;
    expiresIn: number | null;
  }> {
    const url = new URL(`${THREADS_GRAPH_HOST}/refresh_access_token`);
    url.searchParams.set('grant_type', 'th_refresh_token');
    url.searchParams.set('access_token', longLivedToken);

    const response = await fetch(url.toString());
    if (!response.ok) {
      const error = await response.text();
      this.logger.error(`Failed to renew Threads token: ${error}`);
      throw new BadRequestException(`Failed to renew token: ${error}`);
    }

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new BadRequestException('Token renewal returned no access_token');
    }
    return {
      accessToken: data.access_token,
      expiresIn: typeof data.expires_in === 'number' ? data.expires_in : null,
    };
  }

  /**
   * Swap a short-lived Threads user token for a long-lived (60-day) one.
   *
   * The OAuth code exchange returns a token that is valid for ONE hour and
   * carries no `expires_in`. Stored as-is it dies an hour after every connect,
   * with no expiry on the row for the renewal cron to act on. Meta's fix is
   * `grant_type=th_exchange_token` with the app secret, which must happen
   * while the short-lived token is still alive: "Expired short-lived tokens
   * cannot be exchanged."
   *
   * Same graph-root host as `refreshLongLivedToken`. The secret is passed in
   * by the caller (`OAuthService`), so it is the secret of the same app that
   * issued the token, whether that lives in `platform_credentials` or env.
   *
   * Throws when Meta refuses: the connect must fail rather than store a token
   * that silently dies within the hour. Never logs the secret or a token
   * (the request URL carries both).
   */
  async exchangeForLongLivedToken(
    shortLivedToken: string,
    clientSecret: string,
  ): Promise<{ accessToken: string; expiresIn: number }> {
    const url = new URL(`${THREADS_GRAPH_HOST}/access_token`);
    url.searchParams.set('grant_type', 'th_exchange_token');
    url.searchParams.set('client_secret', clientSecret);
    url.searchParams.set('access_token', shortLivedToken);

    const response = await fetch(url.toString(), { method: 'GET' });
    if (!response.ok) {
      const reason = await metaErrorMessage(response);
      this.logger.error(
        `Threads long-lived token exchange failed: HTTP ${response.status} ${reason}`,
      );
      throw new BadRequestException(
        `Could not get a long-lived Threads token: ${reason}`,
      );
    }

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new BadRequestException(
        'Threads long-lived token exchange returned no access_token',
      );
    }
    return {
      accessToken: data.access_token,
      // Never null: a null lifetime leaves tokenExpiresAt empty, and the
      // renewal cron skips such rows, so the token would lapse at day 60.
      expiresIn:
        typeof data.expires_in === 'number' && data.expires_in > 0
          ? data.expires_in
          : LONG_LIVED_TOKEN_SECONDS,
    };
  }

  /**
   * Verify token is valid
   */
  async verifyToken(accessToken: string): Promise<boolean> {
    try {
      await this.getUserProfile(accessToken);
      return true;
    } catch {
      return false;
    }
  }
}
