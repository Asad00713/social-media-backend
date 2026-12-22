import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  FetchedDm,
  CreatedDm,
  DmConversationSummary,
  ResolvedChannel,
} from '../../inbox/adapters/inbox-adapter.interface';
import {
  assertPublicHost,
  fetchPublic,
  fetchPublicMedia,
  UnsafeUrlError,
  type PublicRequestInit,
} from '../../common/net/public-fetch';

/** Shown when a Mastodon server address is not a public host. */
export const MASTODON_SERVER_UNREACHABLE =
  "That Mastodon server address isn't reachable from the internet.";

/** Deadline for one Mastodon API call: a server that never answers. */
const MASTODON_API_TIMEOUT_MS = 15_000;
/**
 * The media upload sends the whole file (up to Mastodon's 40 MB video cap)
 * in one buffered POST, so it gets longer than an API call.
 */
const MASTODON_MEDIA_UPLOAD_TIMEOUT_MS = 120_000;

/** A remote error body goes to the log, cut short; never to the client. */
const MAX_LOGGED_BODY = 500;
function truncateForLog(body: string): string {
  return body.length > MAX_LOGGED_BODY
    ? `${body.slice(0, MAX_LOGGED_BODY)}… [${body.length - MAX_LOGGED_BODY} more chars]`
    : body;
}

/**
 * Every request to a Mastodon server. The server address is user-supplied
 * (typed at connect, then stored on the channel), so it goes through the SSRF
 * guard: public hosts only, pinned at connect, redirects NOT followed (a 3xx
 * is a non-ok answer and fails the call like any other).
 */
/** Mastodon's default cap on media per status. */
const MASTODON_MEDIA_PER_STATUS = 4;

/**
 * What Mastodon answers a status replying to one it no longer has (404), or
 * to one this account may no longer see or answer (422).
 */
const STALE_PARENT_STATUSES: ReadonlySet<number> = new Set([404, 422]);

/** A status POST the server refused, with the HTTP status it answered. */
class MastodonStatusRefusedError extends BadRequestException {
  constructor(
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
  }
}

/** `mention` (lower-cased, with its @) appears in `text` as a whole handle, not inside a longer one. */
function mentionIn(text: string, mention: string): boolean {
  let at = text.indexOf(mention);
  while (at !== -1) {
    const before = at === 0 ? '' : text[at - 1];
    const after = text[at + mention.length] ?? '';
    if (!/[\w@.]/.test(before) && !/[\w@-]/.test(after)) return true;
    at = text.indexOf(mention, at + 1);
  }
  return false;
}

async function mastodonFetch(
  url: string,
  init: PublicRequestInit = {},
  timeoutMs = MASTODON_API_TIMEOUT_MS,
): Promise<Response> {
  try {
    return await fetchPublic(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      throw new BadRequestException(MASTODON_SERVER_UNREACHABLE);
    }
    throw err;
  }
}

export interface MastodonApp {
  id: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  instanceUrl: string;
}

export interface MastodonAccount {
  id: string;
  username: string;
  acct: string; // username@instance for remote, username for local
  displayName: string;
  avatar: string;
  header: string;
  followersCount: number;
  followingCount: number;
  statusesCount: number;
  note: string; // Bio in HTML
  url: string;
}

export interface MastodonStatus {
  id: string;
  uri: string;
  url: string;
  content: string;
  createdAt: string;
  reblogsCount: number;
  favouritesCount: number;
  repliesCount: number;
}

/**
 * Who may quote a status — `quote_approval_policy`. The only three values
 * the API accepts.
 */
export type MastodonQuoteApprovalPolicy = 'public' | 'followers' | 'nobody';

/**
 * The Mastodon API version that added quote posts.
 *
 * Stated in docs.joinmastodon.org/methods/statuses (POST /api/v1/statuses,
 * version history): "4.5.0 (`mastodon` API version 7) - `quoted_status_id`
 * and `quote_approval_policy` added". `api_versions.mastodon` itself exists
 * from 4.3.0 (docs.joinmastodon.org/entities/Instance), so a server older
 * than 4.3 — or a fork that does not report it — reads as 0 here.
 */
export const MASTODON_QUOTE_API_VERSION = 7;

export interface MastodonMediaAttachment {
  id: string;
  type: 'image' | 'video' | 'gifv' | 'audio' | 'unknown';
  url: string;
  previewUrl: string;
}

/**
 * Mastodon's poll bounds.
 *
 * The API reference states neither, but every mainstream instance ships
 * the stock `max_options: 4` and refuses a single-answer poll, so these
 * are enforced here rather than discovered as a rejected post.
 */
const MIN_MASTODON_POLL_OPTIONS = 2;
const MAX_MASTODON_POLL_OPTIONS = 4;

@Injectable()
export class MastodonService {
  private readonly logger = new Logger(MastodonService.name);

  constructor(private readonly configService: ConfigService) {}

  /**
   * Normalize instance URL: always https://, no trailing slash.
   *
   * Mastodon requires TLS, and requests never follow redirects (SSRF guard),
   * so an `http://` address, typed or already stored, is rewritten to
   * https here, on every read, instead of relying on the server's redirect.
   */
  private normalizeInstanceUrl(instanceUrl: string): string {
    const host = instanceUrl
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '');
    return `https://${host}`;
  }

  /**
   * Register the application with a Mastodon instance
   * This needs to be done once per instance
   */
  async registerApp(
    instanceUrl: string,
    redirectUri: string,
    appName: string = 'Schedura',
  ): Promise<MastodonApp> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);
    // First contact with an address the user just typed: refuse localhost or
    // an internal name up front, before anything is registered or stored.
    try {
      await assertPublicHost(normalizedUrl);
    } catch {
      throw new BadRequestException(MASTODON_SERVER_UNREACHABLE);
    }

    const response = await mastodonFetch(`${normalizedUrl}/api/v1/apps`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_name: appName,
        redirect_uris: redirectUri,
        scopes: 'read write follow',
        website:
          this.configService.get<string>('APP_URL') || 'https://schedura.com',
      }),
    });

    if (!response.ok) {
      // The body is the remote server's: log it (truncated), never echo it.
      const errorData = await response.text();
      this.logger.error(
        `Failed to register Mastodon app: HTTP ${response.status} ${truncateForLog(errorData)}`,
      );
      throw new BadRequestException(
        'Failed to register app with Mastodon instance',
      );
    }

    const data = await response.json();

    return {
      id: data.id,
      clientId: data.client_id,
      clientSecret: data.client_secret,
      redirectUri,
      instanceUrl: normalizedUrl,
    };
  }

  /**
   * Generate the OAuth authorization URL
   */
  getAuthorizationUrl(
    instanceUrl: string,
    clientId: string,
    redirectUri: string,
    state: string,
  ): string {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);
    const url = new URL(`${normalizedUrl}/oauth/authorize`);

    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'read write follow');
    url.searchParams.set('state', state);

    return url.toString();
  }

  /**
   * Exchange authorization code for access token
   */
  async exchangeCodeForToken(
    instanceUrl: string,
    clientId: string,
    clientSecret: string,
    code: string,
    redirectUri: string,
  ): Promise<{
    accessToken: string;
    tokenType: string;
    scope: string;
    createdAt: number;
  }> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);

    const response = await mastodonFetch(`${normalizedUrl}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code,
        scope: 'read write follow',
      }),
    });

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(
        `Failed to exchange code for token: HTTP ${response.status} ${truncateForLog(errorData)}`,
      );
      throw new BadRequestException('Failed to authenticate with Mastodon');
    }

    const data = await response.json();

    return {
      accessToken: data.access_token,
      tokenType: data.token_type,
      scope: data.scope,
      createdAt: data.created_at,
    };
  }

  /**
   * Verify credentials and get account info
   */
  async verifyCredentials(
    instanceUrl: string,
    accessToken: string,
  ): Promise<MastodonAccount> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);

    const response = await mastodonFetch(
      `${normalizedUrl}/api/v1/accounts/verify_credentials`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
    );

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to verify Mastodon credentials: ${errorData}`);
      throw new BadRequestException('Failed to verify Mastodon credentials');
    }

    const data = await response.json();

    return {
      id: data.id,
      username: data.username,
      acct: data.acct,
      displayName: data.display_name || data.username,
      avatar: data.avatar,
      header: data.header,
      followersCount: data.followers_count,
      followingCount: data.following_count,
      statusesCount: data.statuses_count,
      note: data.note,
      url: data.url,
    };
  }

  /**
   * Get account info by ID
   */
  async getAccount(
    instanceUrl: string,
    accessToken: string,
    accountId: string,
  ): Promise<MastodonAccount> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);

    const response = await mastodonFetch(
      `${normalizedUrl}/api/v1/accounts/${accountId}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
    );

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to get Mastodon account: ${errorData}`);
      throw new BadRequestException('Failed to get Mastodon account');
    }

    const data = await response.json();

    return {
      id: data.id,
      username: data.username,
      acct: data.acct,
      displayName: data.display_name || data.username,
      avatar: data.avatar,
      header: data.header,
      followersCount: data.followers_count,
      followingCount: data.following_count,
      statusesCount: data.statuses_count,
      note: data.note,
      url: data.url,
    };
  }

  /**
   * Create a text-only status (toot)
   */
  async createStatus(
    instanceUrl: string,
    accessToken: string,
    status: string,
    options?: {
      inReplyToId?: string;
      sensitive?: boolean;
      spoilerText?: string;
      visibility?: 'public' | 'unlisted' | 'private' | 'direct';
      language?: string;
      scheduledAt?: string; // ISO 8601 datetime
      mediaIds?: string[];
      /**
       * A poll. Mastodon's own rule: a status carries a poll OR media,
       * never both — supplying a poll means media attachments cannot be
       * used — so the caller decides which, and this is dropped when
       * media is present rather than failing the post.
       */
      poll?: {
        options: string[];
        expiresInSeconds: number;
        multiple?: boolean;
      };
      /**
       * `quote_approval_policy` — who may quote this status.
       *
       * Added in Mastodon 4.5.0 (API version 7). Omitted, "the user's
       * default setting will be used instead" — an ACCOUNT preference, not
       * `public`, so leaving it out is the only way to respect it. The API
       * ignores it for `private` and `direct` posts, whose policy is always
       * `nobody`. On an instance older than 4.5 it is an unknown parameter,
       * which the API does not document as rejected (INFERRED: ignored).
       */
      quoteApprovalPolicy?: MastodonQuoteApprovalPolicy;
      /**
       * `quoted_status_id` — the status this one quotes (4.5.0, API
       * version 7). The API raises an error "if the status does not exist,
       * the author does not have access to it, or quoting is denied" by the
       * quoted post's policy; quoting a `private` post narrows this one's
       * visibility to `private` (all stated, POST /api/v1/statuses). An
       * OLDER server does not document it as rejected — INFERRED: ignored,
       * which would publish the text without its quote. The publisher
       * checks the version first so that never happens.
       */
      quotedStatusId?: string;
    },
  ): Promise<MastodonStatus> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);

    const body: Record<string, any> = {
      status,
    };

    if (options?.inReplyToId) body.in_reply_to_id = options.inReplyToId;
    if (options?.sensitive !== undefined) body.sensitive = options.sensitive;
    if (options?.spoilerText) body.spoiler_text = options.spoilerText;
    if (options?.visibility) body.visibility = options.visibility;
    if (options?.language) body.language = options.language;
    if (options?.scheduledAt) body.scheduled_at = options.scheduledAt;
    if (options?.mediaIds && options.mediaIds.length > 0) {
      body.media_ids = options.mediaIds;
    }
    if (options?.quoteApprovalPolicy) {
      body.quote_approval_policy = options.quoteApprovalPolicy;
    }
    if (options?.quotedStatusId) {
      body.quoted_status_id = options.quotedStatusId;
    }

    // Poll or media, never both. Media wins: the attachments are already
    // uploaded by this point, so dropping the poll loses a setting while
    // dropping the media would lose the upload too.
    const poll = options?.poll;
    const hasMedia = (options?.mediaIds?.length ?? 0) > 0;
    if (poll && !hasMedia) {
      const pollOptions = poll.options
        .map((o) => o.trim())
        .filter(Boolean)
        .slice(0, MAX_MASTODON_POLL_OPTIONS);
      // `options` and `expires_in` must be provided together, and a poll
      // with one answer is not a poll.
      if (pollOptions.length >= MIN_MASTODON_POLL_OPTIONS) {
        body.poll = {
          options: pollOptions,
          expires_in: poll.expiresInSeconds,
          multiple: poll.multiple === true,
        };
      }
    }

    const response = await mastodonFetch(`${normalizedUrl}/api/v1/statuses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to create Mastodon status: ${errorData}`);
      throw new BadRequestException(
        `Failed to create post on Mastodon: ${errorData}`,
      );
    }

    const data = await response.json();

    return {
      id: data.id,
      uri: data.uri,
      url: data.url,
      content: data.content,
      createdAt: data.created_at,
      reblogsCount: data.reblogs_count || 0,
      favouritesCount: data.favourites_count || 0,
      repliesCount: data.replies_count || 0,
    };
  }

  /**
   * Upload media attachment.
   *
   * `overrideContentType` lets the caller force a specific MIME type — needed
   * because Mastodon's `MediaTypeSpoofValidator` does a string-equal compare
   * between the declared Content-Type and what libmagic detects from bytes.
   * Browser MediaRecorder emits `audio/webm;codecs=opus`; libmagic detects
   * `audio/webm` — different strings, so Mastodon rejects with
   * "File has contents that are not what they are reported to be". Stripping
   * codec parameters (or accepting an explicit type from the inbox upload
   * record) sidesteps that mismatch.
   *
   * `focus` is the focal point in Mastodon's own form, "x,y" with both in
   * -1..1 (see `toMastodonFocus`). It is sent as a part of the multipart form
   * and only when given: Mastodon centres the crop without it, and an empty
   * part would be one more field an older instance could reject.
   */
  async uploadMedia(
    instanceUrl: string,
    accessToken: string,
    mediaUrl: string,
    description?: string,
    overrideContentType?: string,
    focus?: string,
  ): Promise<MastodonMediaAttachment> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);

    // Download the media from URL
    const mediaResponse = await fetchPublicMedia(mediaUrl);
    if (!mediaResponse.ok) {
      throw new BadRequestException(`Failed to fetch media: ${mediaUrl}`);
    }

    const mediaBuffer = Buffer.from(await mediaResponse.arrayBuffer());
    const rawMimeType =
      overrideContentType ||
      mediaResponse.headers.get('content-type') ||
      'application/octet-stream';
    // Strip any `;codecs=...` / `;charset=...` parameter so the declared MIME
    // matches what libmagic will detect (which never includes the parameter).
    const mimeType = rawMimeType.split(';')[0].trim();

    // Determine filename from URL or use default
    const urlParts = mediaUrl.split('/');
    const filename = urlParts[urlParts.length - 1].split('?')[0] || 'media';

    // Create form data
    const boundary = `----FormBoundary${Date.now().toString(16)}`;
    const parts: (string | Buffer)[] = [];

    // Add file field
    parts.push(`--${boundary}\r\n`);
    parts.push(
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n`,
    );
    parts.push(`Content-Type: ${mimeType}\r\n\r\n`);
    parts.push(mediaBuffer);
    parts.push('\r\n');

    // Add description if provided
    if (description) {
      parts.push(`--${boundary}\r\n`);
      parts.push(`Content-Disposition: form-data; name="description"\r\n\r\n`);
      parts.push(`${description}\r\n`);
    }

    // Add the focal point if provided
    if (focus) {
      parts.push(`--${boundary}\r\n`);
      parts.push(`Content-Disposition: form-data; name="focus"\r\n\r\n`);
      parts.push(`${focus}\r\n`);
    }

    parts.push(`--${boundary}--\r\n`);

    // Combine all parts into a single buffer
    const bodyParts = parts.map((part) =>
      typeof part === 'string' ? Buffer.from(part, 'utf-8') : part,
    );
    const body = Buffer.concat(bodyParts);

    const response = await mastodonFetch(
      `${normalizedUrl}/api/v2/media`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
      },
      MASTODON_MEDIA_UPLOAD_TIMEOUT_MS,
    );

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to upload Mastodon media: ${errorData}`);
      throw new BadRequestException(
        `Failed to upload media to Mastodon: ${errorData}`,
      );
    }

    const data = await response.json();

    // If status is 202, media is still processing - poll for completion
    if (response.status === 202) {
      return this.waitForMediaProcessing(normalizedUrl, accessToken, data.id);
    }

    return {
      id: data.id,
      type: data.type,
      url: data.url,
      previewUrl: data.preview_url,
    };
  }

  /**
   * Wait for media to finish processing
   */
  private async waitForMediaProcessing(
    instanceUrl: string,
    accessToken: string,
    mediaId: string,
    maxAttempts: number = 30,
  ): Promise<MastodonMediaAttachment> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const response = await mastodonFetch(
        `${instanceUrl}/api/v1/media/${mediaId}`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        },
      );

      if (response.status === 200) {
        const data = await response.json();
        return {
          id: data.id,
          type: data.type,
          url: data.url,
          previewUrl: data.preview_url,
        };
      }

      if (response.status !== 206) {
        // 206 means still processing
        const errorData = await response.text();
        throw new BadRequestException(`Media processing failed: ${errorData}`);
      }

      // Wait 2 seconds before next attempt
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    throw new BadRequestException('Media processing timed out');
  }

  /**
   * Create a post with images
   */
  async createImagePost(
    instanceUrl: string,
    accessToken: string,
    text: string,
    imageUrls: string[],
    altTexts?: string[],
    visibility?: 'public' | 'unlisted' | 'private' | 'direct',
  ): Promise<MastodonStatus> {
    // Upload all images first
    const mediaIds: string[] = [];

    for (let i = 0; i < imageUrls.length && i < 4; i++) {
      const altText = altTexts?.[i];
      const media = await this.uploadMedia(
        instanceUrl,
        accessToken,
        imageUrls[i],
        altText,
      );
      mediaIds.push(media.id);
    }

    // Create status with media
    return this.createStatus(instanceUrl, accessToken, text, {
      mediaIds,
      visibility,
    });
  }

  /**
   * Create a post with video
   */
  async createVideoPost(
    instanceUrl: string,
    accessToken: string,
    text: string,
    videoUrl: string,
    description?: string,
    visibility?: 'public' | 'unlisted' | 'private' | 'direct',
  ): Promise<MastodonStatus> {
    // Upload video
    const media = await this.uploadMedia(
      instanceUrl,
      accessToken,
      videoUrl,
      description,
    );

    // Create status with media
    return this.createStatus(instanceUrl, accessToken, text, {
      mediaIds: [media.id],
      visibility,
    });
  }

  /**
   * Delete a status
   */
  async deleteStatus(
    instanceUrl: string,
    accessToken: string,
    statusId: string,
  ): Promise<void> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);

    const response = await mastodonFetch(
      `${normalizedUrl}/api/v1/statuses/${statusId}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
    );

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to delete Mastodon status: ${errorData}`);
      throw new BadRequestException('Failed to delete post from Mastodon');
    }
  }

  /**
   * Favourite (or unfavourite) a status.
   * https://docs.joinmastodon.org/methods/statuses/#favourite
   */
  async setFavourite(
    instanceUrl: string,
    accessToken: string,
    statusId: string,
    favourited: boolean,
  ): Promise<void> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);
    const action = favourited ? 'favourite' : 'unfavourite';
    const response = await mastodonFetch(
      `${normalizedUrl}/api/v1/statuses/${statusId}/${action}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Mastodon ${action} failed: ${errorData}`);
      throw new Error(`Mastodon ${action} failed: ${response.status}`);
    }
  }

  /**
   * Get user's statuses
   */
  async getAccountStatuses(
    instanceUrl: string,
    accessToken: string,
    accountId: string,
    limit: number = 20,
    maxId?: string,
  ): Promise<{
    statuses: MastodonStatus[];
    nextMaxId?: string;
  }> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);
    const url = new URL(
      `${normalizedUrl}/api/v1/accounts/${accountId}/statuses`,
    );
    url.searchParams.set('limit', Math.min(limit, 40).toString());
    if (maxId) {
      url.searchParams.set('max_id', maxId);
    }

    const response = await mastodonFetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to get Mastodon statuses: ${errorData}`);
      throw new BadRequestException('Failed to fetch Mastodon posts');
    }

    const data = await response.json();

    const statuses = data.map((status: any) => ({
      id: status.id,
      uri: status.uri,
      url: status.url,
      content: status.content,
      createdAt: status.created_at,
      reblogsCount: status.reblogs_count || 0,
      favouritesCount: status.favourites_count || 0,
      repliesCount: status.replies_count || 0,
    }));

    return {
      statuses,
      nextMaxId:
        statuses.length > 0 ? statuses[statuses.length - 1].id : undefined,
    };
  }

  /**
   * Revoke access token
   */
  async revokeToken(
    instanceUrl: string,
    clientId: string,
    clientSecret: string,
    accessToken: string,
  ): Promise<void> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);

    const response = await mastodonFetch(`${normalizedUrl}/oauth/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        token: accessToken,
      }),
    });

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to revoke Mastodon token: ${errorData}`);
      // Don't throw - revocation is best effort
    }
  }

  /**
   * The server's Mastodon API version (`api_versions.mastodon` from
   * GET /api/v2/instance), or 0 when it does not say — a server before
   * 4.3.0, a fork, or an instance that could not be read.
   */
  async getApiVersion(instanceUrl: string): Promise<number> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);
    try {
      const response = await mastodonFetch(`${normalizedUrl}/api/v2/instance`);
      if (!response.ok) return 0;
      const data = (await response.json()) as {
        api_versions?: { mastodon?: unknown };
      };
      const version = data.api_versions?.mastodon;
      return typeof version === 'number' ? version : 0;
    } catch {
      return 0;
    }
  }

  /**
   * The local id of the status a pasted link points at, on THIS server.
   *
   * GET /api/v2/search with `resolve=true` and `type=statuses`: "if `q` is
   * a HTTPS URL … resolving the URL and returning the matching status …
   * is attempted" (stated, docs.joinmastodon.org/methods/search). Resolving
   * needs a user token with `read:search`, which our `read` scope covers.
   * The id it returns is this server's id for the post, which is what
   * `quoted_status_id` takes — a remote post's id on its own server would
   * be meaningless here.
   */
  async resolveStatusUrl(
    instanceUrl: string,
    accessToken: string,
    link: string,
  ): Promise<string> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);
    const url = new URL(`${normalizedUrl}/api/v2/search`);
    url.searchParams.set('q', link);
    url.searchParams.set('type', 'statuses');
    url.searchParams.set('resolve', 'true');
    url.searchParams.set('limit', '1');

    const response = await mastodonFetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(
        `Mastodon could not look up the post to quote (${response.status})`,
      );
    }
    const data = (await response.json()) as {
      statuses?: Array<{ id?: unknown }>;
    };
    const id = data.statuses?.[0]?.id;
    if (typeof id !== 'string' || id === '') {
      throw new Error(
        'The post to quote could not be found from your server — check the link',
      );
    }
    return id;
  }

  // ==========================================================================
  // Inbox — fetch status context (descendants = the comment thread)
  // ==========================================================================

  /**
   * Fetch the context of a status — both ancestors and descendants. For our
   * inbox we only consume `descendants`, which is the flat list of replies
   * (Mastodon flattens nested replies into a single list with `in_reply_to_id`
   * pointers so we can rebuild the tree client-side).
   */
  async getStatusContext(
    instanceUrl: string,
    accessToken: string,
    statusId: string,
  ): Promise<{
    ancestors: MastodonStatusContextEntry[];
    descendants: MastodonStatusContextEntry[];
  }> {
    const normalizedUrl = this.normalizeInstanceUrl(instanceUrl);
    const response = await mastodonFetch(
      `${normalizedUrl}/api/v1/statuses/${encodeURIComponent(statusId)}/context`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(
        `Failed to fetch Mastodon status context: ${errorData}`,
      );
      throw new BadRequestException('Failed to fetch Mastodon status context');
    }

    const data = await response.json();
    return {
      ancestors: (data.ancestors ?? []) as MastodonStatusContextEntry[],
      descendants: (data.descendants ?? []) as MastodonStatusContextEntry[],
    };
  }

  // ==========================================================================
  // Mastodon Direct DM — Phase 2.1
  // ==========================================================================
  // Mastodon "DMs" are statuses with visibility=direct, grouped natively via
  // /api/v1/conversations. Each conversation has an id, unread flag, accounts
  // (participants), and a `last_status`. To fetch the full thread, walk the
  // status `context` (ancestors + descendants).

  /**
   * Strip HTML tags from Mastodon status content to produce plain text.
   */
  private stripHtml(html: string): string {
    if (!html) return '';
    // Replace common block-level tags with newlines/spaces before stripping,
    // so paragraphs/line-breaks don't collapse into a wall of text.
    return html
      .replace(/<br\s*\/?>(?=)/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
  }

  /**
   * Strip leading @-mentions from a DM status body for display.
   *
   * Why: Mastodon's DM protocol requires every recipient to be @-mentioned at
   * the START of the status body, otherwise delivery doesn't happen. These
   * leading mentions are bookkeeping, not user-intended content. Showing
   * `@asad289 Hello` in the chat bubble when the user's display name is
   * already @asad289 looks broken — strip them.
   *
   * Trade-off: a sender who intentionally wrote `@friend hi` at the start of
   * their message will see the `@friend` stripped. Acceptable for now since
   * 99% of DM bodies are protocol-prefixed mentions, not content mentions.
   * Mid-sentence and trailing @-mentions are preserved.
   */
  private stripLeadingMentions(text: string): string {
    if (!text) return '';
    // Matches one or more @-handles at the very start, separated by whitespace.
    // Handle shape: @username or @username@instance.tld
    return text.replace(/^(?:@[\w-]+(?:@[\w.-]+)?\s+)+/, '').trim();
  }

  /**
   * Convenience: strip HTML then strip leading mentions, for any field that
   * surfaces in the inbox UI (status body, conversation preview, etc.).
   */
  private toDisplayText(html: string): string {
    return this.stripLeadingMentions(this.stripHtml(html));
  }

  /**
   * Extract the Mastodon instance host from the channel metadata.
   * Falls back to `mastodon.social` if not configured.
   */
  private getInstanceFromChannel(channel: ResolvedChannel): string {
    const instance =
      (channel.metadata?.instance as string | undefined) ||
      (channel.metadata?.instanceUrl as string | undefined) ||
      (channel.metadata?.instance_url as string | undefined);

    if (!instance) {
      throw new BadRequestException(
        'Mastodon channel is missing `instance` in metadata — cannot resolve API host',
      );
    }
    return this.normalizeInstanceUrl(instance);
  }

  /**
   * Fetch a single Mastodon conversation by id (paginates if necessary).
   * Returns the raw conversation object or null if not found.
   */
  private async findConversationById(
    instanceUrl: string,
    accessToken: string,
    conversationId: string,
  ): Promise<MastodonConversation | null> {
    let maxId: string | undefined;
    // Cap pagination so we don't run away forever.
    for (let page = 0; page < 5; page++) {
      const url = new URL(`${instanceUrl}/api/v1/conversations`);
      url.searchParams.set('limit', '40');
      if (maxId) url.searchParams.set('max_id', maxId);

      const response = await mastodonFetch(url.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!response.ok) {
        const errorData = await response.text();
        this.logger.error(
          `Failed to list Mastodon conversations: ${errorData}`,
        );
        throw new BadRequestException('Failed to list Mastodon conversations');
      }

      const data = (await response.json()) as MastodonConversation[];
      if (!Array.isArray(data) || data.length === 0) return null;

      const match = data.find((c) => c.id === conversationId);
      if (match) return match;

      maxId = data[data.length - 1]?.id;
      if (!maxId) return null;
    }

    return null;
  }

  /**
   * Build a participant-based synthetic conversation id for Mastodon DMs.
   *
   * Why this exists: Mastodon's `/api/v1/conversations` returns a NEW
   * `conversation.id` for every fresh direct-visibility status thread, even
   * when the same two users are involved. Two unrelated standalone posts
   * from the same sender = two separate Mastodon conversations.
   *
   * Users expect one inbox thread per sender (Messenger/IG/WhatsApp model).
   * So we synthesize a stable id from the sorted non-self participant ids and
   * use that as our internal conversation_id. Multiple Mastodon conversations
   * sharing the same participant set collapse into one inbox thread.
   *
   * Format: `m:<sortedOtherAccountIds-joined-by-colon>`
   */
  private buildSyntheticConvoId(
    channel: ResolvedChannel,
    accounts: { id: string }[] | undefined,
  ): string | null {
    const otherIds = (accounts ?? [])
      .filter((a) => a.id !== channel.platformAccountId)
      .map((a) => a.id)
      .filter(Boolean)
      .sort();
    if (otherIds.length === 0) return null;
    return `m:${otherIds.join(':')}`;
  }

  /**
   * Pagination-walk /api/v1/conversations and return every conversation whose
   * non-self participant set matches the synthetic id. Capped at 5 pages × 40.
   */
  private async findConversationsBySyntheticId(
    instanceUrl: string,
    accessToken: string,
    channel: ResolvedChannel,
    syntheticConvoId: string,
  ): Promise<MastodonConversation[]> {
    const matching: MastodonConversation[] = [];
    let maxId: string | undefined;

    for (let page = 0; page < 5; page++) {
      const url = new URL(`${instanceUrl}/api/v1/conversations`);
      url.searchParams.set('limit', '40');
      if (maxId) url.searchParams.set('max_id', maxId);

      const response = await mastodonFetch(url.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!response.ok) {
        const errorData = await response.text();
        this.logger.error(
          `Failed to list Mastodon conversations: ${errorData}`,
        );
        throw new BadRequestException('Failed to list Mastodon conversations');
      }

      const data = (await response.json()) as MastodonConversation[];
      if (!Array.isArray(data) || data.length === 0) break;

      for (const convo of data) {
        if (
          this.buildSyntheticConvoId(channel, convo.accounts) ===
          syntheticConvoId
        ) {
          matching.push(convo);
        }
      }

      maxId = data[data.length - 1]?.id;
      if (!maxId || data.length < 40) break;
    }

    return matching;
  }

  /**
   * Map a raw Mastodon status to our FetchedDm shape.
   */
  private mapStatusToFetchedDm(
    status: MastodonStatusContextEntry,
    conversationId: string,
    selfAccountId: string,
  ): FetchedDm {
    const fromMe = status.account?.id === selfAccountId;
    const text = this.toDisplayText(status.content ?? '');

    // Phase 2.3 — Mastodon attaches media via `media_attachments[]` on the
    // status object. Each entry has type (image/video/gifv/audio), url, and
    // preview_url. We normalize to our DmAttachment shape.
    const rawMedia = Array.isArray(
      (
        status as MastodonStatusContextEntry & {
          media_attachments?: Array<{
            type?: string;
            url?: string;
            preview_url?: string;
          }>;
        }
      ).media_attachments,
    )
      ? (
          status as MastodonStatusContextEntry & {
            media_attachments: Array<{
              type?: string;
              url?: string;
              preview_url?: string;
            }>;
          }
        ).media_attachments
      : [];

    const attachments = rawMedia
      .filter((m) => !!m.url)
      .map((m) => {
        const kind: 'image' | 'video' | 'audio' | 'file' =
          m.type === 'image' || m.type === 'gifv'
            ? 'image'
            : m.type === 'video'
              ? 'video'
              : m.type === 'audio'
                ? 'audio'
                : 'file';
        return {
          kind,
          url: m.url!,
          thumbnailUrl: m.preview_url,
        };
      });

    return {
      conversationId,
      platformItemId: status.id,
      platformParentId: status.in_reply_to_id ?? null,
      author: fromMe
        ? null
        : {
            platformId: status.account.id,
            handle: status.account.acct || status.account.username,
            displayName: status.account.display_name || status.account.username,
            avatarUrl: status.account.avatar,
          },
      text,
      platformCreatedAt: new Date(status.created_at),
      fromMe,
      attachments: attachments.length > 0 ? attachments : undefined,
      metadata: {
        uri: status.uri,
        url: status.url,
        inReplyToAccountId: status.in_reply_to_account_id ?? null,
        accountAcct: status.account.acct,
      },
    };
  }

  /**
   * List Mastodon direct conversations.
   * Endpoint: GET /api/v1/conversations
   */
  async listDirectConversations(
    channel: ResolvedChannel,
    since?: Date,
  ): Promise<DmConversationSummary[]> {
    const instanceUrl = this.getInstanceFromChannel(channel);
    const url = new URL(`${instanceUrl}/api/v1/conversations`);
    url.searchParams.set('limit', '40');

    const response = await mastodonFetch(url.toString(), {
      headers: { Authorization: `Bearer ${channel.accessToken}` },
    });

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to list Mastodon conversations: ${errorData}`);
      throw new BadRequestException('Failed to list Mastodon conversations');
    }

    const conversations = (await response.json()) as MastodonConversation[];
    if (!Array.isArray(conversations)) return [];

    // Group Mastodon conversations by participant set. Mastodon makes a brand
    // new conversation.id for every standalone direct status, so two replies
    // from the same sender that weren't threaded together show up as two
    // separate API conversations. We collapse them under one synthetic id so
    // the inbox shows ONE thread per sender (like Messenger/IG).
    const groups = new Map<string, MastodonConversation[]>();
    for (const convo of conversations) {
      const syntheticId = this.buildSyntheticConvoId(channel, convo.accounts);
      if (!syntheticId) continue; // self-only or empty — skip
      const bucket = groups.get(syntheticId) ?? [];
      bucket.push(convo);
      groups.set(syntheticId, bucket);
    }

    const summaries: DmConversationSummary[] = [];

    for (const [syntheticId, convos] of groups) {
      // Sort newest-first so summary reflects the latest activity.
      convos.sort((a, b) => {
        const aT = a.last_status
          ? new Date(a.last_status.created_at).getTime()
          : 0;
        const bT = b.last_status
          ? new Date(b.last_status.created_at).getTime()
          : 0;
        return bT - aT;
      });
      const latestConvo = convos[0];
      const lastStatus = latestConvo.last_status;
      if (!lastStatus) continue;

      const others = (latestConvo.accounts ?? []).filter(
        (a) => a.id !== channel.platformAccountId,
      );
      const participantAcct = others[0] ?? latestConvo.accounts?.[0] ?? null;
      if (!participantAcct) continue;

      const lastMessageAt = new Date(lastStatus.created_at);
      if (since && lastMessageAt <= since) continue;

      summaries.push({
        conversationId: syntheticId,
        participant: {
          platformId: participantAcct.id,
          handle: participantAcct.acct || participantAcct.username,
          displayName: participantAcct.display_name || participantAcct.username,
          avatarUrl: participantAcct.avatar,
        },
        lastMessageText: this.toDisplayText(lastStatus.content ?? ''),
        lastMessageAt,
        lastMessageFromMe: lastStatus.account?.id === channel.platformAccountId,
        // Aggregate unread across all merged Mastodon conversations.
        unreadCount: convos.reduce((n, c) => n + (c.unread ? 1 : 0), 0),
        metadata: {
          latestStatusId: lastStatus.id,
          latestStatusUri: lastStatus.uri,
          latestMastodonConvoId: latestConvo.id,
          allMastodonConvoIds: convos.map((c) => c.id),
          participantAcct: participantAcct.acct || participantAcct.username,
          participantId: participantAcct.id,
          accountIds: (latestConvo.accounts ?? []).map((a) => a.id),
        },
      });
    }

    return summaries;
  }

  /**
   * Fetch all messages in a Mastodon direct conversation. The conversation id
   * resolves to its `last_status.id`; we walk context.ancestors + last_status
   * + descendants to get the full thread.
   */
  async fetchDirectConversationMessages(
    channel: ResolvedChannel,
    conversationId: string,
    since?: Date,
  ): Promise<FetchedDm[]> {
    const instanceUrl = this.getInstanceFromChannel(channel);

    // Backward-compat: if an old caller still passes a raw Mastodon convo.id
    // (no "m:" prefix), look it up directly and walk that single thread.
    if (!conversationId.startsWith('m:')) {
      const single = await this.findConversationById(
        instanceUrl,
        channel.accessToken,
        conversationId,
      );
      if (!single?.last_status) return [];
      return this.walkConvoContext(
        instanceUrl,
        channel,
        single,
        conversationId,
        since,
      );
    }

    // Synthetic id (participant-based) — find ALL Mastodon conversations
    // matching this participant set and walk each. Their statuses get merged
    // into one chronological thread.
    const matching = await this.findConversationsBySyntheticId(
      instanceUrl,
      channel.accessToken,
      channel,
      conversationId,
    );
    if (matching.length === 0) {
      this.logger.warn(
        `Mastodon synthetic convo ${conversationId} has no matching conversations`,
      );
      return [];
    }

    const allStatuses: FetchedDm[] = [];
    for (const convo of matching) {
      if (!convo.last_status) continue;
      const subset = await this.walkConvoContext(
        instanceUrl,
        channel,
        convo,
        conversationId,
        since,
      );
      allStatuses.push(...subset);
    }

    // De-duplicate by platformItemId (status.id) across all walked threads.
    const seen = new Set<string>();
    const unique = allStatuses.filter((s) => {
      if (seen.has(s.platformItemId)) return false;
      seen.add(s.platformItemId);
      return true;
    });

    unique.sort(
      (a, b) => a.platformCreatedAt.getTime() - b.platformCreatedAt.getTime(),
    );
    return unique;
  }

  /**
   * Walk one Mastodon conversation's thread (its last_status + ancestors +
   * descendants) and shape each direct-visibility status into FetchedDm.
   * Shared by both the single-id legacy path and the synthetic-id path.
   */
  private async walkConvoContext(
    instanceUrl: string,
    channel: ResolvedChannel,
    convo: MastodonConversation,
    conversationIdForDb: string,
    since?: Date,
  ): Promise<FetchedDm[]> {
    const lastStatus = convo.last_status;
    if (!lastStatus) return [];

    const contextResponse = await mastodonFetch(
      `${instanceUrl}/api/v1/statuses/${encodeURIComponent(lastStatus.id)}/context`,
      { headers: { Authorization: `Bearer ${channel.accessToken}` } },
    );

    if (!contextResponse.ok) {
      const errorData = await contextResponse.text();
      this.logger.error(
        `Failed to fetch Mastodon status context: ${errorData}`,
      );
      // Don't throw — caller may be walking multiple convos; let the others
      // succeed and just skip this one.
      return [];
    }

    const contextData = (await contextResponse.json()) as {
      ancestors?: MastodonStatusContextEntry[];
      descendants?: MastodonStatusContextEntry[];
    };

    const lastStatusEntry: MastodonStatusContextEntry = {
      id: lastStatus.id,
      uri: lastStatus.uri,
      url: lastStatus.url,
      content: lastStatus.content,
      created_at: lastStatus.created_at,
      in_reply_to_id: lastStatus.in_reply_to_id ?? null,
      in_reply_to_account_id: lastStatus.in_reply_to_account_id ?? null,
      account: lastStatus.account,
      visibility: lastStatus.visibility,
    };

    const all: MastodonStatusContextEntry[] = [
      ...(contextData.ancestors ?? []),
      lastStatusEntry,
      ...(contextData.descendants ?? []),
    ];

    const seen = new Set<string>();
    const unique = all.filter((s) => {
      if (!s?.id) return false;
      if (seen.has(s.id)) return false;
      seen.add(s.id);
      return true;
    });

    const directOnly = unique.filter(
      (s) => !s.visibility || s.visibility === 'direct',
    );

    const sinceMs = since ? since.getTime() : 0;
    return directOnly
      .filter((s) => new Date(s.created_at).getTime() > sinceMs)
      .map((s) =>
        this.mapStatusToFetchedDm(
          s,
          conversationIdForDb,
          channel.platformAccountId,
        ),
      );
  }

  /**
   * Send a Mastodon direct message — posts a new status with visibility=direct
   * as a reply to the conversation's last_status, or to `options.inReplyToId`
   * when the teammate chose a message to answer.
   * Endpoint: POST /api/v1/statuses
   *   body: { status: "@user text", visibility: 'direct', in_reply_to_id }
   */
  async sendDirectMessage(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    options: { inReplyToId?: string } = {},
  ): Promise<CreatedDm> {
    const instanceUrl = this.getInstanceFromChannel(channel);

    // Resolve to a real Mastodon conversation. Synthetic ids (participant-based)
    // need to pick the LATEST matching Mastodon convo to reply into; legacy
    // raw ids still go through findConversationById.
    let conversation: MastodonConversation | null = null;
    if (conversationId.startsWith('m:')) {
      const matching = await this.findConversationsBySyntheticId(
        instanceUrl,
        channel.accessToken,
        channel,
        conversationId,
      );
      if (matching.length === 0) {
        throw new BadRequestException(
          `No Mastodon conversation matches synthetic id ${conversationId} — has the participant ever messaged this account?`,
        );
      }
      matching.sort((a, b) => {
        const aT = a.last_status
          ? new Date(a.last_status.created_at).getTime()
          : 0;
        const bT = b.last_status
          ? new Date(b.last_status.created_at).getTime()
          : 0;
        return bT - aT;
      });
      conversation = matching[0];
    } else {
      conversation = await this.findConversationById(
        instanceUrl,
        channel.accessToken,
        conversationId,
      );
    }

    if (!conversation || !conversation.last_status) {
      throw new BadRequestException(
        `Mastodon conversation ${conversationId} not found — cannot send reply`,
      );
    }

    const lastStatus = conversation.last_status;

    // Recipient(s): every account in the conversation that isn't us. Mastodon
    // requires every direct-message recipient to be @-mentioned in the status
    // body, otherwise the visibility=direct still posts but the other party
    // won't receive it in their conversation.
    const recipients = (conversation.accounts ?? []).filter(
      (a) => a.id !== channel.platformAccountId,
    );

    if (recipients.length === 0) {
      throw new BadRequestException(
        `Mastodon conversation ${conversationId} has no other participants to message`,
      );
    }

    const mentions = recipients
      .map((a) => `@${a.acct || a.username}`)
      .join(' ');

    const statusBody = `${mentions} ${text}`.trim();

    const data = await this.answeringChosenOrLast(
      { chosen: options.inReplyToId, last: lastStatus.id },
      async (inReplyToId) => {
        const response = await mastodonFetch(`${instanceUrl}/api/v1/statuses`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${channel.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            status: statusBody,
            visibility: 'direct',
            in_reply_to_id: inReplyToId,
          }),
        });
        if (!response.ok) {
          const errorData = await response.text();
          this.logger.error(`Failed to send Mastodon DM: ${errorData}`);
          throw new MastodonStatusRefusedError(
            `Failed to send Mastodon direct message: ${errorData}`,
            response.status,
          );
        }
        return (await response.json()) as {
          id: string;
          content?: string;
          created_at: string;
        };
      },
    );

    return {
      conversationId,
      platformItemId: data.id,
      text: this.toDisplayText(data.content ?? statusBody),
      platformCreatedAt: new Date(data.created_at),
    };
  }

  /**
   * Edit the text of a direct message we sent (PUT /api/v1/statuses/:id,
   * Mastodon 3.5+). A DM reaches only the accounts it @-mentions, and the
   * stored text has those mentions stripped, so the new text goes out behind
   * the mentions the status has now (read from it first); one already typed
   * into the new text is not repeated. The edit endpoint takes no
   * visibility, so the status stays direct. A content warning is sent back
   * unchanged, since an edit without `spoiler_text` clears it.
   * https://docs.joinmastodon.org/methods/statuses/#edit
   */
  async editDirectMessage(
    channel: ResolvedChannel,
    statusId: string,
    text: string,
  ): Promise<void> {
    const instanceUrl = this.getInstanceFromChannel(channel);
    const url = `${instanceUrl}/api/v1/statuses/${encodeURIComponent(statusId)}`;
    const headers = { Authorization: `Bearer ${channel.accessToken}` };

    const current = await mastodonFetch(url, { method: 'GET', headers });
    if (!current.ok) {
      const errorData = await current.text();
      this.logger.error(`Failed to read Mastodon DM to edit: ${errorData}`);
      throw new BadRequestException(
        `Failed to edit Mastodon direct message: ${current.status} ${errorData}`,
      );
    }
    const status = (await current.json()) as {
      spoiler_text?: string;
      mentions?: Array<{ acct?: string; username?: string }>;
    };

    const typed = text.toLowerCase();
    const mentions = (status.mentions ?? [])
      .map((m) => m.acct || m.username)
      .filter((acct): acct is string => !!acct)
      .map((acct) => `@${acct}`)
      .filter((mention) => !mentionIn(typed, mention.toLowerCase()))
      .join(' ');

    const response = await mastodonFetch(url, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: `${mentions} ${text}`.trim(),
        ...(status.spoiler_text ? { spoiler_text: status.spoiler_text } : {}),
      }),
    });
    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Failed to edit Mastodon DM: ${errorData}`);
      throw new BadRequestException(
        `Failed to edit Mastodon direct message: ${response.status} ${errorData}`,
      );
    }
  }

  /**
   * Send a Mastodon direct message with media attachments. Phase 2.3.
   * Flow: upload each attachment URL to Mastodon (downloads from R2 → re-uploads
   * to fediverse), gather media_ids, then post a status with visibility=direct
   * and the media_ids array. More than four go as replies in the same thread.
   * The first status answers `options.inReplyToId` when given, else the
   * conversation's last status.
   */
  async sendDirectMessageWithAttachments(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    attachments: Array<{ url: string; contentType: string }>,
    options: { inReplyToId?: string } = {},
  ): Promise<CreatedDm> {
    const instanceUrl = this.getInstanceFromChannel(channel);

    let conversation: MastodonConversation | null = null;
    if (conversationId.startsWith('m:')) {
      const matching = await this.findConversationsBySyntheticId(
        instanceUrl,
        channel.accessToken,
        channel,
        conversationId,
      );
      if (matching.length === 0) {
        throw new BadRequestException(
          `No Mastodon conversation matches synthetic id ${conversationId}`,
        );
      }
      matching.sort((a, b) => {
        const aT = a.last_status
          ? new Date(a.last_status.created_at).getTime()
          : 0;
        const bT = b.last_status
          ? new Date(b.last_status.created_at).getTime()
          : 0;
        return bT - aT;
      });
      conversation = matching[0];
    } else {
      conversation = await this.findConversationById(
        instanceUrl,
        channel.accessToken,
        conversationId,
      );
    }

    if (!conversation?.last_status) {
      throw new BadRequestException(
        `Mastodon conversation ${conversationId} not found`,
      );
    }

    const recipients = (conversation.accounts ?? []).filter(
      (a) => a.id !== channel.platformAccountId,
    );
    if (recipients.length === 0) {
      throw new BadRequestException(
        'Mastodon conversation has no other participants',
      );
    }
    const mentions = recipients
      .map((a) => `@${a.acct || a.username}`)
      .join(' ');
    const statusBody = `${mentions} ${text}`.trim();

    // Upload every attachment first, so a file Mastodon refuses sends
    // nothing at all.
    const mediaIds: string[] = [];
    for (const att of attachments) {
      const uploaded = await this.uploadMedia(
        instanceUrl,
        channel.accessToken,
        att.url,
        undefined,
        att.contentType, // explicit MIME — sidesteps R2 / libmagic mismatch
      );
      mediaIds.push(uploaded.id);
    }

    // A status takes at most four media. More go out as replies in the same
    // thread, to the same people, so none is dropped; the text rides on the
    // first, which is the message the inbox keeps.
    const groups: string[][] = [];
    for (let i = 0; i < mediaIds.length; i += MASTODON_MEDIA_PER_STATUS) {
      groups.push(mediaIds.slice(i, i + MASTODON_MEDIA_PER_STATUS));
    }
    if (groups.length === 0) groups.push([]);

    let first: { id: string; content?: string; created_at: string } | null =
      null;
    const lastStatusId = conversation.last_status.id;
    let replyTo = lastStatusId;
    let sentFiles = 0;
    for (let g = 0; g < groups.length; g++) {
      const body = g === 0 ? statusBody || mentions : mentions;
      const post = (inReplyToId: string) =>
        this.postDirectStatus(instanceUrl, channel.accessToken, {
          status: body,
          inReplyToId,
          mediaIds: groups[g],
        });
      let posted: { id: string; content?: string; created_at: string };
      try {
        // The first status answers the chosen one; the rest chain onto it.
        posted =
          g === 0
            ? await this.answeringChosenOrLast(
                { chosen: options.inReplyToId, last: lastStatusId },
                post,
              )
            : await post(replyTo);
      } catch (err) {
        if (!first) throw err;
        // Part of it is out: say exactly how much, not a bare failure.
        const reason = err instanceof Error ? err.message : String(err);
        throw new BadRequestException(
          `Mastodon sent the message with ${sentFiles} of ${mediaIds.length} files, then refused the rest: ${reason.replace(/^Failed to send Mastodon DM with attachments: /, '')}`,
        );
      }
      first ??= posted;
      replyTo = posted.id;
      sentFiles += groups[g].length;
    }

    return {
      conversationId,
      platformItemId: first!.id,
      text: this.toDisplayText(first!.content ?? statusBody),
      platformCreatedAt: new Date(first!.created_at),
    };
  }

  private async postDirectStatus(
    instanceUrl: string,
    accessToken: string,
    input: { status: string; inReplyToId: string; mediaIds: string[] },
  ): Promise<{ id: string; content?: string; created_at: string }> {
    const response = await mastodonFetch(`${instanceUrl}/api/v1/statuses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: input.status, // status field is required even if blank
        visibility: 'direct',
        in_reply_to_id: input.inReplyToId,
        media_ids: input.mediaIds,
      }),
    });

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(
        `Failed to send Mastodon DM with attachments: ${errorData}`,
      );
      throw new MastodonStatusRefusedError(
        `Failed to send Mastodon DM with attachments: ${errorData}`,
        response.status,
      );
    }
    return response.json();
  }

  /**
   * Post a DM status answering `parent.chosen`, or the conversation's last
   * status when none was chosen. We only know about the deletes we saw: a
   * chosen status the server no longer has refuses the reply, and so would
   * every retry and scheduled fire, so the status goes once more answering
   * the last one (as it did before a message could be chosen). Any other
   * refusal is thrown as it is, and a post that went out is never repeated.
   */
  private async answeringChosenOrLast<T>(
    parent: { chosen?: string; last: string },
    post: (inReplyToId: string) => Promise<T>,
  ): Promise<T> {
    const { chosen, last } = parent;
    try {
      return await post(chosen || last);
    } catch (err) {
      if (
        !chosen ||
        chosen === last ||
        !(err instanceof MastodonStatusRefusedError) ||
        !STALE_PARENT_STATUSES.has(err.httpStatus)
      ) {
        throw err;
      }
      this.logger.warn(
        `Mastodon refused a reply to status ${chosen} (${err.httpStatus}); answering the conversation's last status ${last} instead`,
      );
      return post(last);
    }
  }
}

/**
 * Raw Mastodon conversation shape from /api/v1/conversations.
 */
interface MastodonConversation {
  id: string;
  unread: boolean;
  accounts: Array<{
    id: string;
    username: string;
    acct: string;
    display_name: string;
    avatar: string;
  }>;
  last_status:
    | (MastodonStatusContextEntry & {
        visibility?: 'public' | 'unlisted' | 'private' | 'direct';
      })
    | null;
}

export interface MastodonStatusContextEntry {
  id: string;
  uri: string;
  url: string;
  content: string; // HTML
  created_at: string;
  in_reply_to_id: string | null;
  in_reply_to_account_id: string | null;
  favourites_count?: number;
  visibility?: 'public' | 'unlisted' | 'private' | 'direct';
  account: {
    id: string;
    username: string;
    acct: string;
    display_name: string;
    avatar: string;
  };
}
