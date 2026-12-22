import {
  NonCommentableMediaError,
  nonCommentableReason,
} from '../../inbox/lib/non-commentable-media.error';
import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import type {
  FetchedDm,
  CreatedDm,
  DmConversationSummary,
} from '../../inbox/adapters/inbox-adapter.interface';
import {
  MAX_IMAGE_BYTES,
  fetchPublicMedia,
} from '../../common/net/public-fetch';
import { type VideoThumbnail, downloadVideoThumbnail } from './video-thumbnail';

/**
 * Facebook/Instagram Page and Account data structures
 */
export interface FacebookPage {
  id: string;
  name: string;
  accessToken: string; // Page Access Token (long-lived)
  category: string;
  pictureUrl: string | null;
  username: string | null;
  followersCount: number;
  fanCount: number;
  instagramBusinessAccount: InstagramAccount | null;
}

export interface InstagramAccount {
  id: string;
  username: string;
  name: string;
  profilePictureUrl: string | null;
  followersCount: number;
  mediaCount: number;
  biography: string | null;
}

export interface FacebookUser {
  id: string;
  name: string;
  email: string | null;
  pictureUrl: string | null;
}

/**
 * Optional settings for a Page post (`/feed` or `/photos`), all sent only
 * when set. Both edges document all three (Page feed and Page photos
 * references, "Publishing"/"Creating" sections).
 */
export interface FacebookPostOptions {
  /** `backdated_time`, in Unix seconds — "a time in the past". */
  backdatedTime?: number;
  /** `targeting` — "limits the audience for this content". */
  targeting?: { age_min: number };
  /** `place` — "Page ID of a location associated with this post". */
  place?: string;
}

/** A photo on a Page post, with its alt text when it has one. */
export interface FacebookPhoto {
  url: string;
  /**
   * `alt_text_custom` - "Accessible alternative description for an image"
   * (Page Photos reference, "Creating").
   */
  altText?: string;
}

/**
 * What a feed VIDEO (`POST /{page-id}/videos`) takes besides the file.
 *
 * The Page Videos reference lists `backdated_post` ("Settings to allow
 * backdated video post", with `backdated_time`) and `targeting` (`age_min`
 * 13/15/18/21/25). It lists NO `place`, so a feed video cannot carry a
 * location - the publisher reports that as a warning instead of sending a
 * key the edge does not document.
 */
export interface FacebookVideoOptions {
  thumbnailUrl?: string;
  /** `backdated_post.backdated_time`, in Unix seconds — a time in the past. */
  backdatedTime?: number;
  targeting?: { age_min: number };
}

/**
 * One of the workspace's Pages, as the composer's Location and Collaborator
 * pickers need it. `location` is null when the Page has none (or it could not
 * be read): only "pages with valid locations" can be a `place`.
 */
export interface FacebookPageLocation {
  id: string;
  name: string;
  location: string | null;
}

/** Optional settings for a Reel, all sent only when set. */
export interface FacebookReelOptions {
  /** The Reel's title — `title` on the finish call of `/video_reels`. */
  title?: string;
  /** `place` on the finish call — the Page id of a location. */
  place?: string;
  /**
   * A hosted image to use as the Reel's cover, uploaded to the video's
   * `/thumbnails` edge between the transfer and the publish.
   */
  thumbnailUrl?: string;
  /**
   * The Reel's captions as SubRip text, uploaded to the video's
   * `/captions` edge as `captions.<locale>.srt` once the Reel is published.
   */
  captions?: { srt: string; locale: string };
}

/** The largest cover image `/thumbnails` takes, per Meta's reference. */
const MAX_THUMBNAIL_BYTES = 10 * 1024 * 1024;

/**
 * The largest caption file `/{video-id}/captions` takes. Meta's reference
 * says "Caption files are limited to 200K"; read as 200,000 bytes, the
 * stricter of the two readings.
 */
const MAX_CAPTIONS_BYTES = 200_000;

/** A Facebook locale as the caption file name needs it, e.g. `en_US`. */
const CAPTION_LOCALE = /^[a-z]{2}_[A-Z]{2}$/;

/** What every Page read asks for, on `/me/accounts` and on `/{page-id}`. */
const PAGE_FIELDS =
  'id,name,access_token,category,picture.type(large),username,followers_count,fan_count,instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count,biography}';

/**
 * The most `/me/accounts` requests one listing makes. Graph returns 25 Pages
 * a request, so this lists up to 250, and a `paging.next` that never ends
 * cannot hold the connect dialog open.
 */
const MAX_ACCOUNTS_REQUESTS = 10;

/**
 * Anything shaped like a Facebook access token: user and Page tokens both
 * start with `EAA`; an app token is `{app-id}|{app-secret}`.
 */
const FACEBOOK_TOKEN = /EAA[A-Za-z0-9_-]{10,}|\d+\|[A-Za-z0-9_-]{16,}/g;

/** Cuts anything token-shaped out of text that is about to be logged. */
function redactTokens(text: string): string {
  return text.replace(FACEBOOK_TOKEN, '[redacted token]');
}

/**
 * A Graph error reply as one line that is safe to log: only the fields Graph
 * documents for an error, with any token cut out of the message. The body is
 * never logged whole, because Graph can echo a malformed token back inside
 * `message`.
 */
function describeGraphError(body: unknown): string {
  const error = (body as { error?: Record<string, unknown> } | null)?.error;
  if (!error || typeof error !== 'object') return 'no Graph error in reply';
  const parts: string[] = [];
  for (const key of ['code', 'error_subcode', 'type', 'fbtrace_id']) {
    const value = error[key];
    if (typeof value === 'string' || typeof value === 'number') {
      parts.push(`${key}=${value}`);
    }
  }
  if (typeof error.message === 'string') {
    parts.push(`message="${redactTokens(error.message)}"`);
  }
  return parts.join(' ');
}

/** An unknown thrown value's message, with any token cut out. */
function describeThrown(err: unknown): string {
  return redactTokens(err instanceof Error ? err.message : String(err));
}

@Injectable()
export class FacebookService {
  private readonly logger = new Logger(FacebookService.name);
  private readonly graphApiUrl = 'https://graph.facebook.com/v18.0';
  /** One-shot guard for the nested-comments diagnostic dump. */
  private static nestedDiagnosticLoggedOnce = false;

  /**
   * Exchange short-lived token for long-lived token (60 days for user, never expires for page)
   */
  async exchangeForLongLivedToken(
    shortLivedToken: string,
    clientId: string,
    clientSecret: string,
  ): Promise<{ accessToken: string; expiresIn: number }> {
    const url = new URL(`${this.graphApiUrl}/oauth/access_token`);
    url.searchParams.set('grant_type', 'fb_exchange_token');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('client_secret', clientSecret);
    url.searchParams.set('fb_exchange_token', shortLivedToken);

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      this.logger.error(
        `Failed to exchange for long-lived token: ${describeGraphError(error)}`,
      );
      throw new BadRequestException(
        error.error?.message || 'Failed to exchange token',
      );
    }

    const data = await response.json();

    return {
      accessToken: data.access_token,
      expiresIn: data.expires_in || 5184000, // Default to 60 days
    };
  }

  /**
   * Get current user info
   */
  async getCurrentUser(accessToken: string): Promise<FacebookUser> {
    const url = new URL(`${this.graphApiUrl}/me`);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('fields', 'id,name,email,picture.type(large)');

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      this.logger.error(
        `Failed to fetch user info: ${describeGraphError(error)}`,
      );
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch user info',
      );
    }

    const data = await response.json();

    return {
      id: data.id,
      name: data.name,
      email: data.email || null,
      pictureUrl: data.picture?.data?.url || null,
    };
  }

  /**
   * Every Facebook Page the user let the app reach, with its Page Access
   * Token: what the "Choose the Pages to connect" dialog lists.
   *
   * The union of two sources, because neither is complete on its own:
   *
   * - `/me/accounts`, every page of it (`paging.next`, at most
   *   MAX_ACCOUNTS_REQUESTS requests). It misses Pages the user reaches
   *   through a Business Portfolio unless the app holds
   *   `business_management`, which the publishing-only app cannot ask for at
   *   base connect (see `PLATFORM_CONFIG.facebook.oauthScopes`). With
   *   Facebook Login for Business it can come back empty altogether.
   * - The Pages the user ticked on the consent screen, which the token
   *   carries as `granular_scopes[].target_ids` (read via `/debug_token`).
   *   Each one `/me/accounts` did not return is read with `getPage` - the
   *   same call connect makes - so a Page found here can be connected too.
   *
   * `/me/accounts` order comes first, then the granted extras, each Page
   * once. A granted Page that cannot be read is left out with a warning: one
   * bad Page must not cost the user the whole list.
   *
   * Never logs a token: the diagnostic line carries only counts and ids.
   */
  async getUserPages(userAccessToken: string): Promise<FacebookPage[]> {
    const listed = await this.listAccountPages(userAccessToken);
    const pages = new Map(listed.map((page) => [page.id, page]));

    const grantedIds = await this.getGrantedPageIdsFromToken(userAccessToken);
    const added: string[] = [];
    const unreadable: string[] = [];
    for (const pageId of grantedIds) {
      if (pages.has(pageId)) continue;
      try {
        const page = await this.getPage(pageId, userAccessToken);
        if (!page) {
          unreadable.push(pageId);
          this.logger.warn(
            `Granted Facebook Page ${pageId} could not be read with the user token; left out of the list`,
          );
        } else if (!pages.has(page.id)) {
          pages.set(page.id, page);
          added.push(page.id);
        }
      } catch (err) {
        unreadable.push(pageId);
        this.logger.warn(
          `Granted Facebook Page ${pageId} could not be read; left out of the list: ${describeThrown(err)}`,
        );
      }
    }

    const result = Array.from(pages.values());
    const ids = (list: string[]) => `[${list.join(',')}]`;
    const withoutPageToken = result
      .filter((page) => !page.accessToken)
      .map((page) => page.id);
    this.logger.log(
      `Facebook Pages for user: /me/accounts returned ${listed.length} ${ids(listed.map((page) => page.id))}; ` +
        `grant lists ${grantedIds.length} ${ids(grantedIds)}; ` +
        `added from grant ${ids(added)}` +
        (unreadable.length ? `; unreadable ${ids(unreadable)}` : '') +
        (withoutPageToken.length
          ? `; no Page token ${ids(withoutPageToken)}`
          : '') +
        `; listing ${result.length}`,
    );
    return result;
  }

  /**
   * Every Page `/me/accounts` returns, following `paging.next` for at most
   * MAX_ACCOUNTS_REQUESTS requests, each Page once. A refused FIRST request
   * throws, as it always has; a later one ends the paging and keeps what was
   * read, rather than losing the Pages already in hand.
   */
  private async listAccountPages(
    userAccessToken: string,
  ): Promise<FacebookPage[]> {
    const first = new URL(`${this.graphApiUrl}/me/accounts`);
    first.searchParams.set('access_token', userAccessToken);
    first.searchParams.set('fields', PAGE_FIELDS);

    const pages = new Map<string, FacebookPage>();
    let next: string | null = first.toString();
    for (let request = 1; next; request++) {
      if (request > MAX_ACCOUNTS_REQUESTS) {
        this.logger.warn(
          `/me/accounts still had more Pages after ${MAX_ACCOUNTS_REQUESTS} requests; listing the first ${pages.size}`,
        );
        break;
      }

      let response: Response;
      try {
        response = await fetch(next);
      } catch (err) {
        if (request === 1) throw err;
        this.logger.warn(
          `/me/accounts request ${request} threw; listing the ${pages.size} Pages read so far: ${describeThrown(err)}`,
        );
        break;
      }

      if (!response.ok) {
        const error = (await response.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        if (request === 1) {
          this.logger.error(
            `Failed to fetch pages: ${describeGraphError(error)}`,
          );
          throw new BadRequestException(
            error.error?.message || 'Failed to fetch Facebook pages',
          );
        }
        this.logger.warn(
          `/me/accounts request ${request} failed; listing the ${pages.size} Pages read so far: ${describeGraphError(error)}`,
        );
        break;
      }

      const data = (await response.json()) as {
        data?: Array<Record<string, unknown> & { id: string }>;
        paging?: { next?: unknown };
      };
      for (const raw of data.data ?? []) {
        if (!pages.has(raw.id)) pages.set(raw.id, this.mapPage(raw));
      }
      next = this.graphNextLink(data.paging?.next);
    }

    return Array.from(pages.values());
  }

  /**
   * A `paging.next` link, only when it points back at Graph: the link
   * carries the user token, so it is never followed anywhere else.
   */
  private graphNextLink(next: unknown): string | null {
    if (typeof next !== 'string' || !next) return null;
    try {
      if (new URL(next).origin === new URL(this.graphApiUrl).origin) {
        return next;
      }
    } catch {
      // Not a URL: fall through and stop paging.
    }
    this.logger.warn(
      'Ignored a /me/accounts paging.next link that does not point at Graph',
    );
    return null;
  }

  /**
   * Inspects a user access token via `/debug_token` and pulls every Page ID
   * granted to it through granular scopes (the Pages ticked on the consent
   * screen). Returns an empty array if the token has no granular_scopes
   * (i.e. a classic-Login token) or cannot be inspected.
   *
   * Graph answers `/debug_token` only for "an app access token or an app
   * developer's user access token" (debug_token reference); a customer's own
   * token is refused with (#100). So the app token (`{app-id}|{app-secret}`,
   * from the Facebook Login credentials in the environment) asks first. The
   * user token asks only after it: the one way left when the credentials are
   * not in the environment (OAuth can also read them from the database, see
   * `OAuthService.getPlatformCredentials`), and enough for a developer.
   */
  private async getGrantedPageIdsFromToken(
    userAccessToken: string,
  ): Promise<string[]> {
    const appId = process.env.FACEBOOK_CLIENT_ID;
    const appSecret = process.env.FACEBOOK_CLIENT_SECRET;
    const askers = [
      ...(appId && appSecret
        ? [{ label: 'app token', token: `${appId}|${appSecret}` }]
        : []),
      { label: 'user token', token: userAccessToken },
    ];

    for (const [index, asker] of askers.entries()) {
      const inspected = await this.inspectGrant(userAccessToken, asker.token);
      if ('grantedIds' in inspected) return inspected.grantedIds;
      const failure = `debug_token with the ${asker.label} failed: ${inspected.reason}`;
      if (index < askers.length - 1) {
        this.logger.warn(`${failure}; trying the user token`);
      } else {
        this.logger.error(failure);
      }
    }
    return [];
  }

  /**
   * One `/debug_token` call: the Page ids `inputToken`'s granular scopes
   * grant, or why they could not be read. Never throws.
   */
  private async inspectGrant(
    inputToken: string,
    accessToken: string,
  ): Promise<{ grantedIds: string[] } | { reason: string }> {
    const url = new URL(`${this.graphApiUrl}/debug_token`);
    url.searchParams.set('input_token', inputToken);
    url.searchParams.set('access_token', accessToken);

    try {
      const response = await fetch(url.toString());
      const data = (await response.json()) as {
        data?: {
          is_valid?: boolean;
          error?: unknown;
          granular_scopes?: Array<{
            scope: string;
            target_ids?: Array<string | number>;
          }>;
        };
      };
      if (!response.ok || !data.data) {
        return { reason: describeGraphError(data) };
      }
      if (data.data.is_valid === false || data.data.error) {
        return { reason: describeGraphError({ error: data.data.error }) };
      }

      // Page-related scopes whose target_ids identify granted Pages.
      const pageScopes = new Set([
        'pages_show_list',
        'pages_read_engagement',
        'pages_manage_posts',
        'pages_manage_metadata',
        'pages_manage_engagement',
        'pages_read_user_content',
      ]);

      // The reference types target_ids as int[]; Page ids are strings
      // everywhere else, so they are compared as strings.
      const ids = new Set<string>();
      for (const scope of data.data.granular_scopes ?? []) {
        if (!pageScopes.has(scope.scope)) continue;
        for (const id of scope.target_ids ?? []) ids.add(String(id));
      }

      return { grantedIds: Array.from(ids) };
    } catch (err) {
      return { reason: `request threw: ${describeThrown(err)}` };
    }
  }

  /**
   * Maps a raw Facebook API page payload to our internal FacebookPage shape.
   * Extracted so both `/me/accounts` and `/{page_id}` paths can use it.
   */
  private mapPage(page: Record<string, any>): FacebookPage {
    const facebookPage: FacebookPage = {
      id: page.id,
      name: page.name,
      accessToken: page.access_token, // Page Access Token
      category: page.category || 'Page',
      pictureUrl: page.picture?.data?.url || null,
      username: page.username || null,
      followersCount: page.followers_count || 0,
      fanCount: page.fan_count || 0,
      instagramBusinessAccount: null,
    };

    if (page.instagram_business_account) {
      const ig = page.instagram_business_account;
      facebookPage.instagramBusinessAccount = {
        id: ig.id,
        username: ig.username,
        name: ig.name || ig.username,
        profilePictureUrl: ig.profile_picture_url || null,
        followersCount: ig.followers_count || 0,
        mediaCount: ig.media_count || 0,
        biography: ig.biography || null,
      };
    }

    return facebookPage;
  }

  /**
   * Get a single page's details with Page Access Token
   */
  async getPage(
    pageId: string,
    userAccessToken: string,
  ): Promise<FacebookPage | null> {
    const url = new URL(`${this.graphApiUrl}/${pageId}`);
    url.searchParams.set('access_token', userAccessToken);
    url.searchParams.set('fields', PAGE_FIELDS);

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      if (error.error?.code === 190) {
        // Token expired or invalid
        return null;
      }
      this.logger.error(
        `Failed to fetch page ${pageId}: ${describeGraphError(error)}`,
      );
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch page',
      );
    }

    const page = await response.json();

    return {
      id: page.id,
      name: page.name,
      accessToken: page.access_token,
      category: page.category || 'Page',
      pictureUrl: page.picture?.data?.url || null,
      username: page.username || null,
      followersCount: page.followers_count || 0,
      fanCount: page.fan_count || 0,
      instagramBusinessAccount: page.instagram_business_account
        ? {
            id: page.instagram_business_account.id,
            username: page.instagram_business_account.username,
            name:
              page.instagram_business_account.name ||
              page.instagram_business_account.username,
            profilePictureUrl:
              page.instagram_business_account.profile_picture_url || null,
            followersCount:
              page.instagram_business_account.followers_count || 0,
            mediaCount: page.instagram_business_account.media_count || 0,
            biography: page.instagram_business_account.biography || null,
          }
        : null,
    };
  }

  /**
   * Verify a Page Access Token is valid
   */
  async verifyPageToken(pageAccessToken: string): Promise<{
    valid: boolean;
    pageId: string | null;
    expiresAt: Date | null;
  }> {
    const url = new URL(`${this.graphApiUrl}/debug_token`);
    url.searchParams.set('input_token', pageAccessToken);
    url.searchParams.set('access_token', pageAccessToken); // Can use the same token

    try {
      const response = await fetch(url.toString());

      if (!response.ok) {
        return { valid: false, pageId: null, expiresAt: null };
      }

      const data = await response.json();
      const tokenData = data.data;

      return {
        valid: tokenData.is_valid,
        pageId: tokenData.profile_id || null,
        expiresAt:
          tokenData.expires_at === 0
            ? null // Never expires (page tokens)
            : new Date(tokenData.expires_at * 1000),
      };
    } catch {
      return { valid: false, pageId: null, expiresAt: null };
    }
  }

  /**
   * Post to a Facebook Page
   *
   * @param callToActionType - the button on a link post (`LEARN_MORE`,
   *   `SIGN_UP`...). Needs `link`: the button's own link must be the post's
   *   link, so without one there is nothing to attach it to and it is left out.
   */
  async postToPage(
    pageId: string,
    pageAccessToken: string,
    message: string,
    link?: string,
    callToActionType?: string,
    options: FacebookPostOptions = {},
  ): Promise<{ postId: string }> {
    const url = new URL(`${this.graphApiUrl}/${pageId}/feed`);

    const body: Record<string, string> = {
      access_token: pageAccessToken,
      message,
      ...this.postOptionsBody(options),
    };

    if (link) {
      body.link = link;
    }

    // Sent as the JSON text the reference's own example shows
    // (`call_to_action={"type":"SIGN_UP","value":{"link":"..."}}`), and with
    // the same link as the `link` parameter above - "should be the same".
    if (link && callToActionType) {
      body.call_to_action = JSON.stringify({
        type: callToActionType,
        value: { link },
      });
    }

    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.json();
      this.logger.error(`Failed to post to page ${pageId}:`, error);
      throw new BadRequestException(
        error.error?.message || 'Failed to post to page',
      );
    }

    const data = await response.json();
    return { postId: data.id };
  }

  /**
   * A link carousel on a Page - `POST /{page-id}/feed` with `child_attachments`
   * (2-5 objects, each `link` plus `picture`, optional `name`/`description`).
   *
   * Sent as JSON text, the form this service already uses for
   * `call_to_action` and `targeting`. `link` is the post's own link, which
   * Facebook shows on the end card ("See more at ..."): either `link` or
   * `message` must be supplied (stated); using the caption's link for it is
   * INFERRED from the composer's link card, which is built from that link.
   * `multi_share_optimized` is sent false so the cards keep the order chosen;
   * the reference says the reordering applies only to ads, so this is a
   * belt-and-braces default, not a behaviour change for an organic post.
   * No `call_to_action`: the reference documents it on link posts, not on a
   * carousel's cards, and a misplaced key can reject the whole post.
   */
  async postCarouselToPage(
    pageId: string,
    pageAccessToken: string,
    message: string,
    link: string,
    cards: Array<{
      link: string;
      picture: string;
      name?: string;
      description?: string;
    }>,
    options: FacebookPostOptions = {},
  ): Promise<{ postId: string }> {
    const url = new URL(`${this.graphApiUrl}/${pageId}/feed`);

    const body: Record<string, string> = {
      access_token: pageAccessToken,
      message,
      link,
      child_attachments: JSON.stringify(cards),
      multi_share_optimized: 'false',
      ...this.postOptionsBody(options),
    };

    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.json();
      this.logger.error(`Failed to post carousel to page ${pageId}:`, error);
      throw new BadRequestException(
        error.error?.message || 'Failed to post carousel to page',
      );
    }

    const data = await response.json();
    return { postId: data.id };
  }

  /**
   * Post photo to a Facebook Page
   */
  async postPhotoToPage(
    pageId: string,
    pageAccessToken: string,
    imageUrl: string,
    caption?: string,
    options: FacebookPostOptions & { altText?: string } = {},
  ): Promise<{ postId: string }> {
    const url = new URL(`${this.graphApiUrl}/${pageId}/photos`);

    const body: Record<string, string> = {
      access_token: pageAccessToken,
      url: imageUrl,
      ...this.postOptionsBody(options),
    };
    const altText = options.altText?.trim();
    if (altText) body.alt_text_custom = altText;

    if (caption) {
      body.caption = caption;
    }

    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.json();
      this.logger.error(`Failed to post photo to page ${pageId}:`, error);
      throw new BadRequestException(
        error.error?.message || 'Failed to post photo',
      );
    }

    const data = await response.json();
    return { postId: data.post_id || data.id };
  }

  /**
   * A feed post with SEVERAL photos - the multi-photo flow shown in Meta's
   * Page Photos reference (developers.facebook.com/docs/graph-api/reference/
   * page/photos, "Creating" examples): each photo is uploaded to
   * `POST /{page-id}/photos` with `published=false` ("Set to false if you
   * don't want the photo to be published immediately"), then ONE
   * `POST /{page-id}/feed` attaches them all as `attached_media` - one
   * `{"media_fbid": "<photo id>"}` per photo, in order. The feed reference's
   * parameter table does not list `attached_media`; the photos reference's
   * examples are the source.
   *
   * Each photo carries its own `alt_text_custom`. The post-level options
   * (backdate, minimum age, location) go on the feed post, which is what is
   * published. An unpublished photo is not live, so a failure anywhere
   * leaves nothing on the Page.
   */
  async postPhotosToPage(
    pageId: string,
    pageAccessToken: string,
    photos: FacebookPhoto[],
    message?: string,
    options: FacebookPostOptions = {},
  ): Promise<{ postId: string }> {
    const mediaFbids: string[] = [];
    for (const [i, photo] of photos.entries()) {
      const body: Record<string, string> = {
        access_token: pageAccessToken,
        url: photo.url,
        published: 'false',
      };
      const altText = photo.altText?.trim();
      if (altText) body.alt_text_custom = altText;

      const response = await fetch(`${this.graphApiUrl}/${pageId}/photos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const error = (await response.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        this.logger.error(
          `Failed to upload photo ${i + 1} of ${photos.length} to page ${pageId}:`,
          error,
        );
        throw new BadRequestException(
          `Facebook refused photo ${i + 1} of ${photos.length}: ${error?.error?.message ?? `HTTP ${response.status}`}`,
        );
      }
      const data = (await response.json()) as { id?: string };
      if (!data.id) {
        throw new BadRequestException(
          `Facebook returned no id for photo ${i + 1} of ${photos.length}`,
        );
      }
      mediaFbids.push(data.id);
    }

    const feedBody: Record<string, unknown> = {
      access_token: pageAccessToken,
      attached_media: mediaFbids.map((id) => ({ media_fbid: id })),
      ...this.postOptionsBody(options),
    };
    if (message) feedBody.message = message;

    const response = await fetch(`${this.graphApiUrl}/${pageId}/feed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(feedBody),
    });
    if (!response.ok) {
      const error = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      this.logger.error(`Failed to post photos to page ${pageId}:`, error);
      throw new BadRequestException(
        error?.error?.message || 'Failed to post photos',
      );
    }
    const data = (await response.json()) as { id?: string };
    if (!data.id) {
      throw new BadRequestException('Facebook returned no id for the post');
    }
    return { postId: data.id };
  }

  /**
   * Post a photo story to a Facebook Page
   * Photo stories use a two-step process:
   * 1. Upload photo as unpublished
   * 2. Create photo story with the photo_id
   */
  async postPhotoStoryToPage(
    pageId: string,
    pageAccessToken: string,
    imageUrl: string,
  ): Promise<{ postId: string }> {
    this.logger.log(`Creating Facebook photo story for page ${pageId}`);

    // Step 1: Upload photo as unpublished
    const photoUrl = new URL(`${this.graphApiUrl}/${pageId}/photos`);

    const photoBody: Record<string, string> = {
      access_token: pageAccessToken,
      url: imageUrl,
      published: 'false',
    };

    const photoResponse = await fetch(photoUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(photoBody),
    });

    if (!photoResponse.ok) {
      const error = await photoResponse.json();
      this.logger.error('Failed to upload unpublished photo for story:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to upload photo for story',
      );
    }

    const photoData = await photoResponse.json();
    const photoId = photoData.id;
    this.logger.log(`Unpublished photo created: ${photoId}`);

    // Step 2: Create photo story
    const storyUrl = new URL(`${this.graphApiUrl}/${pageId}/photo_stories`);

    const storyBody: Record<string, string> = {
      access_token: pageAccessToken,
      photo_id: photoId,
    };

    const storyResponse = await fetch(storyUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(storyBody),
    });

    if (!storyResponse.ok) {
      const error = await storyResponse.json();
      this.logger.error('Failed to create Facebook photo story:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create Facebook photo story',
      );
    }

    const storyData = await storyResponse.json();
    this.logger.log(
      `Facebook photo story published: ${storyData.post_id || storyData.id}`,
    );
    return { postId: storyData.post_id || storyData.id };
  }

  /**
   * Post a video story to a Facebook Page
   * Video stories use a three-step process:
   * 1. Start upload to get video_id and upload_url
   * 2. Upload the video binary via the upload_url
   * 3. Finish and publish the video story
   */
  async postVideoStoryToPage(
    pageId: string,
    pageAccessToken: string,
    videoUrl: string,
  ): Promise<{ postId: string }> {
    this.logger.log(`Creating Facebook video story for page ${pageId}`);

    // Step 1: Start the upload
    const startUrl = new URL(`${this.graphApiUrl}/${pageId}/video_stories`);

    const startBody: Record<string, string> = {
      access_token: pageAccessToken,
      upload_phase: 'start',
    };

    const startResponse = await fetch(startUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(startBody),
    });

    if (!startResponse.ok) {
      const error = await startResponse.json();
      this.logger.error('Failed to start video story upload:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to start video story upload',
      );
    }

    const startData = await startResponse.json();
    const videoId = startData.video_id;
    const uploadUrl = startData.upload_url;
    this.logger.log(`Video story upload started, video_id: ${videoId}`);

    // Step 2: Upload the video binary
    const uploadResponse = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${pageAccessToken}`,
        file_url: videoUrl,
      },
    });

    if (!uploadResponse.ok) {
      const error = await uploadResponse.json();
      this.logger.error('Failed to upload video for story:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to upload video for story',
      );
    }

    this.logger.log('Video uploaded successfully, finishing story...');

    // Step 3: Finish and publish
    const finishUrl = new URL(`${this.graphApiUrl}/${pageId}/video_stories`);

    const finishBody: Record<string, string> = {
      access_token: pageAccessToken,
      upload_phase: 'finish',
      video_id: videoId,
    };

    const finishResponse = await fetch(finishUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(finishBody),
    });

    if (!finishResponse.ok) {
      const error = await finishResponse.json();
      this.logger.error('Failed to finish video story:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to publish video story',
      );
    }

    const finishData = await finishResponse.json();
    this.logger.log(
      `Facebook video story published: ${finishData.post_id || finishData.id}`,
    );
    return { postId: finishData.post_id || finishData.id };
  }

  /**
   * Publishes a Reel to a Facebook Page using the resumable upload API with file_url.
   *
   * 3-phase flow:
   *  1. start  — POST /{page-id}/video_reels?upload_phase=start → returns video_id + upload_url
   *  2. upload — POST upload_url with `file_url` header (Facebook pulls the video)
   *  3. finish — POST /{page-id}/video_reels?upload_phase=finish&video_id=<id>&video_state=PUBLISHED&description=<caption>
   *
   * @param pageId — the Facebook Page ID
   * @param pageAccessToken — Page Access Token (NOT user token)
   * @param videoUrl — publicly accessible URL of the vertical 9:16 video
   * @param description — caption for the Reel (optional)
   * @param options — title (sent on the finish call), cover image (uploaded
   *   before it) and captions (uploaded after it). A cover or captions that
   *   cannot be set do NOT fail the Reel: it is published without them and
   *   the reason comes back as `thumbnailWarning` / `captionsWarning`.
   * @returns the published Reel's post ID
   */
  async postReelToPage(
    pageId: string,
    pageAccessToken: string,
    videoUrl: string,
    description: string = '',
    options: FacebookReelOptions = {},
  ): Promise<{
    postId: string;
    thumbnailWarning?: string;
    captionsWarning?: string;
  }> {
    // Phase 1: start
    const startUrl = new URL(`${this.graphApiUrl}/${pageId}/video_reels`);
    startUrl.searchParams.set('upload_phase', 'start');
    startUrl.searchParams.set('access_token', pageAccessToken);
    const startRes = await fetch(startUrl.toString(), { method: 'POST' });
    if (!startRes.ok) {
      const err = (await startRes.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new BadRequestException(
        `Facebook Reel init failed: ${err?.error?.message ?? `HTTP ${startRes.status}`}`,
      );
    }
    const startData = (await startRes.json()) as {
      video_id?: string;
      upload_url?: string;
    };
    if (!startData.video_id || !startData.upload_url) {
      throw new BadRequestException(
        'Facebook Reel start phase returned no video_id/upload_url',
      );
    }

    // Phase 2: transfer via file_url (Facebook pulls the video from the URL)
    const uploadRes = await fetch(startData.upload_url, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${pageAccessToken}`,
        file_url: videoUrl,
      },
    });
    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      this.logger.error(`Facebook Reel transfer failed: ${errText}`);
      throw new BadRequestException(
        `Facebook Reel transfer failed: HTTP ${uploadRes.status}`,
      );
    }
    const uploadData = (await uploadRes.json().catch(() => ({}))) as {
      success?: boolean;
    };
    if (uploadData.success === false) {
      throw new BadRequestException('Facebook Reel transfer reported failure');
    }

    // Cover (soft step): between the transfer and the publish. Meta's Reels
    // guide only links "Add a custom cover photo" to the Video Thumbnails
    // reference and gives no order; setting it before the finish call is what
    // the one open-source Reels publisher we found does (fb_poster, reels.rs),
    // so that order is INFERRED, not stated. The Reel is not yet live, so a
    // cover that cannot be set must not stop it publishing - it goes out with
    // the cover Facebook picks, and the reason is reported.
    let thumbnailWarning: string | undefined;
    if (options.thumbnailUrl) {
      try {
        await this.setVideoThumbnail(
          startData.video_id,
          pageAccessToken,
          options.thumbnailUrl,
        );
      } catch (err) {
        thumbnailWarning = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Facebook Reel ${startData.video_id}: cover not set, publishing without it: ${thumbnailWarning}`,
        );
      }
    }

    // Phase 3: finish (publish immediately)
    const finishUrl = new URL(`${this.graphApiUrl}/${pageId}/video_reels`);
    finishUrl.searchParams.set('upload_phase', 'finish');
    finishUrl.searchParams.set('video_id', startData.video_id);
    finishUrl.searchParams.set('video_state', 'PUBLISHED');
    if (description) finishUrl.searchParams.set('description', description);
    // `title` belongs to the FINISH call (the publish step of the Reels guide),
    // beside `description` — not to the start call, which takes only the phase.
    if (options.title) finishUrl.searchParams.set('title', options.title);
    // The Reels guide: "include the parameter `place` ... in the publish call".
    if (options.place) finishUrl.searchParams.set('place', options.place);
    finishUrl.searchParams.set('access_token', pageAccessToken);
    const finishRes = await fetch(finishUrl.toString(), { method: 'POST' });
    if (!finishRes.ok) {
      const err = (await finishRes.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new BadRequestException(
        `Facebook Reel finish failed: ${err?.error?.message ?? `HTTP ${finishRes.status}`}`,
      );
    }
    const finishData = (await finishRes.json().catch(() => ({}))) as {
      success?: boolean;
    };
    if (finishData.success === false) {
      throw new BadRequestException('Facebook Reel finish reported failure');
    }

    // The video_id from phase 1 is the post ID for the published Reel
    this.logger.log(`Published Facebook Reel: ${startData.video_id}`);

    // Captions (soft step): AFTER the publish. The captions reference has no
    // create - only an UPDATE of an existing video's captions - and the Reels
    // guide does not mention captions at all, so a Reel's video id being
    // accepted and this order are both INFERRED. The Reel is already live, so
    // a refusal is a warning, never a failed post.
    let captionsWarning: string | undefined;
    if (options.captions) {
      try {
        await this.setVideoCaptions(
          startData.video_id,
          pageAccessToken,
          options.captions.srt,
          options.captions.locale,
        );
      } catch (err) {
        captionsWarning = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Facebook Reel ${startData.video_id}: captions not set: ${captionsWarning}`,
        );
      }
    }

    return {
      postId: startData.video_id,
      ...(thumbnailWarning ? { thumbnailWarning } : {}),
      ...(captionsWarning ? { captionsWarning } : {}),
    };
  }

  /**
   * Uploads a video's captions: `POST /{video-id}/captions` with the SubRip
   * text as the multipart `captions_file`.
   *
   * Meta's reference (Video Captions, "Updating"): `captions_file` is "Caption
   * file in SRT (SubRip Text) format. File name must be in the format
   * filename.locale.srt" (error 386 gives `filename.en_US.srt`), files are
   * "limited to 200K", and it returns `{ success }`. `default_locale` is not
   * sent: it is optional, and an optional flag is sent only when set.
   */
  async setVideoCaptions(
    videoId: string,
    pageAccessToken: string,
    srt: string,
    locale: string,
  ): Promise<void> {
    if (!CAPTION_LOCALE.test(locale)) {
      throw new Error(`"${locale}" is not a caption locale (like en_US)`);
    }
    const bytes = Buffer.byteLength(srt, 'utf8');
    if (bytes === 0) throw new Error('the caption file is empty');
    if (bytes > MAX_CAPTIONS_BYTES) {
      throw new Error('the caption file is over the 200K Facebook takes');
    }

    const form = new FormData();
    form.append('access_token', pageAccessToken);
    form.append(
      'captions_file',
      new Blob([srt], { type: 'application/x-subrip' }),
      `captions.${locale}.srt`,
    );

    // No Content-Type header: fetch writes the multipart boundary itself.
    const res = await fetch(`${this.graphApiUrl}/${videoId}/captions`, {
      method: 'POST',
      body: form,
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(
        `Facebook rejected the captions: ${err?.error?.message ?? `HTTP ${res.status}`}`,
      );
    }
    const data = (await res.json().catch(() => ({}))) as { success?: boolean };
    if (data.success === false) {
      throw new Error('Facebook reported the captions as not set');
    }
  }

  /**
   * The body keys for a Page post's options — shared by `/feed` and
   * `/photos`, which both list `backdated_time`, `targeting` and `place`.
   *
   * `targeting` goes as JSON text, the way `call_to_action` already does on
   * this request. `backdated_time` is Unix seconds: the feed reference types
   * it a float, the photos reference a datetime; that a datetime accepts a
   * Unix timestamp is INFERRED (Graph's usual datetime handling), not stated.
   */
  private postOptionsBody(
    options: FacebookPostOptions,
  ): Record<string, string> {
    const body: Record<string, string> = {};
    if (options.backdatedTime !== undefined) {
      body.backdated_time = String(options.backdatedTime);
    }
    if (options.targeting) body.targeting = JSON.stringify(options.targeting);
    if (options.place) body.place = options.place;
    return body;
  }

  /**
   * Invites another Page to collaborate on a published Reel:
   * `POST /{video-id}/collaborators` with `target_id` (Reels publishing
   * guide, "Collaborators"). The other Page has to accept it, and Meta caps
   * it at "10 collaborator invitation per Page per 24 hours".
   *
   * Sent once the Reel is published - the guide gives no order; after is
   * INFERRED from the edge hanging off the video.
   */
  async inviteReelCollaborator(
    videoId: string,
    pageAccessToken: string,
    targetPageId: string,
  ): Promise<void> {
    const url = new URL(`${this.graphApiUrl}/${videoId}/collaborators`);
    url.searchParams.set('target_id', targetPageId);
    url.searchParams.set('access_token', pageAccessToken);
    const res = await fetch(url.toString(), { method: 'POST' });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(
        `Facebook did not send the collaborator invite: ${err?.error?.message ?? `HTTP ${res.status}`}`,
      );
    }
    const data = (await res.json().catch(() => ({}))) as { success?: boolean };
    if (data.success === false) {
      throw new Error('Facebook reported the collaborator invite as not sent');
    }
  }

  /**
   * A Page's name and location, read with that Page's own token.
   *
   * `location` is a Page field (city, country, street, latitude, longitude).
   * A Page counts as having one when it carries a city or coordinates —
   * what makes a location "valid" for `place` is not defined by Meta, so
   * this test is INFERRED.
   */
  async getPageLocation(
    pageId: string,
    pageAccessToken: string,
  ): Promise<FacebookPageLocation> {
    const url = new URL(`${this.graphApiUrl}/${pageId}`);
    url.searchParams.set('fields', 'id,name,location');
    url.searchParams.set('access_token', pageAccessToken);
    const res = await fetch(url.toString());
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(err?.error?.message ?? `HTTP ${res.status}`);
    }
    const page = (await res.json()) as {
      id?: string;
      name?: string;
      location?: {
        city?: string;
        country?: string;
        street?: string;
        latitude?: number;
        longitude?: number;
      };
    };
    const loc = page.location;
    const hasCoords =
      typeof loc?.latitude === 'number' && typeof loc?.longitude === 'number';
    const label = [loc?.city, loc?.country].filter(Boolean).join(', ');
    return {
      id: page.id ?? pageId,
      name: page.name ?? '',
      location: label || (hasCoords ? loc?.street || page.name || null : null),
    };
  }

  /**
   * Sets a video's cover: `POST /{video-id}/thumbnails` with the image as the
   * multipart `source` file and `is_preferred=true`.
   *
   * The edge takes a FILE, not a URL (Meta's reference lists `source`, an
   * image of at most 10 MB, and `is_preferred`), so the image is downloaded
   * here first. Reels link to this edge from "Add a custom cover photo for
   * your reel"; the reference itself describes Video objects and never
   * mentions Reels, so that it accepts a Reel's video id is INFERRED (an open
   * source Reels publisher does exactly this).
   */
  async setVideoThumbnail(
    videoId: string,
    pageAccessToken: string,
    imageUrl: string,
  ): Promise<void> {
    const image = await fetchPublicMedia(imageUrl, {
      maxBytes: MAX_IMAGE_BYTES,
    });
    if (!image.ok) {
      throw new Error(
        `the cover image could not be downloaded (HTTP ${image.status})`,
      );
    }
    const bytes = await image.arrayBuffer();
    if (bytes.byteLength > MAX_THUMBNAIL_BYTES) {
      throw new Error('the cover image is over 10 MB');
    }

    const form = new FormData();
    form.append('access_token', pageAccessToken);
    form.append('is_preferred', 'true');
    form.append(
      'source',
      new Blob([bytes], {
        type: image.headers.get('content-type') ?? 'image/jpeg',
      }),
      'cover.jpg',
    );

    // No Content-Type header: fetch writes the multipart boundary itself.
    const res = await fetch(`${this.graphApiUrl}/${videoId}/thumbnails`, {
      method: 'POST',
      body: form,
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(
        `Facebook rejected the cover: ${err?.error?.message ?? `HTTP ${res.status}`}`,
      );
    }
    const data = (await res.json().catch(() => ({}))) as { success?: boolean };
    if (data.success === false) {
      throw new Error('Facebook reported the cover as not set');
    }
  }

  /**
   * A video on a Page's feed: `POST /{page-id}/videos`, multipart, with the
   * video as `file_url` (Facebook pulls it) and the caption as `description`.
   *
   * Meta's Page Videos reference (stated): `file_url` is "Accessible URL of a
   * video file"; `thumb` is "The video thumbnail raw data to be uploaded and
   * associated with a video" - a FILE, not a URL, so the picture is
   * downloaded here first (through the SSRF guard) and sent in the same
   * request. Publishing needs `pages_manage_posts`, which every Page channel
   * already holds - no new scope.
   *
   * The thumbnail never costs the post:
   * - a picture that cannot be downloaded or is not an image is left out
   *   before anything is sent;
   * - if Facebook refuses the request WITH a picture (a 4xx: the request was
   *   rejected, nothing was created), it is sent once more WITHOUT it.
   * Either way the reason comes back as `thumbnailWarning`. That a refused
   * `thumb` is reported as a 4xx rather than silently dropped is INFERRED.
   */
  async postVideoToPage(
    pageId: string,
    pageAccessToken: string,
    videoUrl: string,
    description: string = '',
    options: FacebookVideoOptions = {},
  ): Promise<{ postId: string; thumbnailWarning?: string }> {
    let thumbnail: VideoThumbnail | undefined;
    let thumbnailWarning: string | undefined;
    if (options.thumbnailUrl) {
      try {
        thumbnail = await downloadVideoThumbnail(options.thumbnailUrl);
      } catch (err) {
        thumbnailWarning = `Posted without the thumbnail: ${err instanceof Error ? err.message : String(err)}`;
        this.logger.warn(`Facebook video on ${pageId}: ${thumbnailWarning}`);
      }
    }

    const send = (thumb: VideoThumbnail | undefined) => {
      const form = new FormData();
      form.append('access_token', pageAccessToken);
      form.append('file_url', videoUrl);
      if (description) form.append('description', description);
      // Page Videos reference: `backdated_post` { backdated_time } and
      // `targeting` { age_min }, each JSON text on this multipart form.
      if (options.backdatedTime !== undefined) {
        form.append(
          'backdated_post',
          JSON.stringify({ backdated_time: options.backdatedTime }),
        );
      }
      if (options.targeting) {
        form.append('targeting', JSON.stringify(options.targeting));
      }
      if (thumb) {
        form.append(
          'thumb',
          new Blob([thumb.bytes], { type: thumb.contentType }),
          thumb.contentType === 'image/png' ? 'thumbnail.png' : 'thumbnail.jpg',
        );
      }
      // No Content-Type header: fetch writes the multipart boundary itself.
      return fetch(`${this.graphApiUrl}/${pageId}/videos`, {
        method: 'POST',
        body: form,
      });
    };

    let res = await send(thumbnail);
    if (!res.ok && thumbnail && res.status >= 400 && res.status < 500) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      thumbnailWarning = `Facebook refused the thumbnail, so the video was posted without it: ${err?.error?.message ?? `HTTP ${res.status}`}`;
      this.logger.warn(`Facebook video on ${pageId}: ${thumbnailWarning}`);
      res = await send(undefined);
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      this.logger.error(`Failed to post video to page ${pageId}:`, err);
      throw new BadRequestException(
        `Facebook video post failed: ${err?.error?.message ?? `HTTP ${res.status}`}`,
      );
    }

    const data = (await res.json().catch(() => ({}))) as { id?: string };
    if (!data.id) {
      throw new BadRequestException('Facebook returned no id for the video');
    }
    return {
      postId: data.id,
      ...(thumbnailWarning ? { thumbnailWarning } : {}),
    };
  }

  /**
   * Post to Instagram Business Account (via Facebook Graph API)
   */
  async postToInstagram(
    instagramAccountId: string,
    pageAccessToken: string,
    imageUrl: string,
    caption?: string,
  ): Promise<{ postId: string }> {
    // Step 1: Create media container
    const containerUrl = new URL(
      `${this.graphApiUrl}/${instagramAccountId}/media`,
    );

    const containerBody: Record<string, string> = {
      access_token: pageAccessToken,
      image_url: imageUrl,
    };

    if (caption) {
      containerBody.caption = caption;
    }

    const containerResponse = await fetch(containerUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(containerBody),
    });

    if (!containerResponse.ok) {
      const error = await containerResponse.json();
      this.logger.error('Failed to create Instagram media container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create Instagram post',
      );
    }

    const containerData = await containerResponse.json();
    const creationId = containerData.id;

    // Step 2: Publish the container
    const publishUrl = new URL(
      `${this.graphApiUrl}/${instagramAccountId}/media_publish`,
    );

    const publishResponse = await fetch(publishUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_token: pageAccessToken,
        creation_id: creationId,
      }),
    });

    if (!publishResponse.ok) {
      const error = await publishResponse.json();
      this.logger.error('Failed to publish Instagram post:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to publish Instagram post',
      );
    }

    const publishData = await publishResponse.json();
    return { postId: publishData.id };
  }

  /**
   * Posts a comment on a published Facebook page post.
   * Uses the Graph API: POST /{post-id}/comments
   *
   * @returns the new comment's ID
   * @throws if the comment cannot be posted (caller should treat as a soft warning, not a publish failure)
   */
  async postComment(
    pageId: string,
    pageAccessToken: string,
    postId: string,
    message: string,
  ): Promise<{ commentId: string }> {
    if (!message || !message.trim()) {
      throw new Error('Comment message is required');
    }

    // Use postId AS-IS. Different FB endpoints return different ID shapes:
    //  • /feed → composite "pageid_postid" (works directly)
    //  • /video_reels → bare video_id (works directly on /{video_id}/comments)
    //  • /photo_stories / /video_stories → bare media_id (works directly)
    // Auto-prepending the pageId for bare IDs (the previous behavior) breaks
    // Reels because "pageid_videoid" is NOT a valid object on Reels.
    void pageId; // intentionally unused — kept in signature for callers that already pass it
    const url = new URL(`${this.graphApiUrl}/${postId}/comments`);
    url.searchParams.set('access_token', pageAccessToken);

    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });

    if (!response.ok) {
      const error = (await response.json().catch(() => ({}))) as {
        error?: { message?: string; code?: number };
      };
      const reason = error?.error?.message ?? `HTTP ${response.status}`;
      const code = error?.error?.code;

      // Permission-denied (#200) — surface what scopes the token ACTUALLY has
      // so the operator can immediately tell whether pages_manage_engagement
      // was actually granted or silently stripped by Meta App Console.
      if (code === 200 || /sufficient permissions/i.test(reason)) {
        const grantedScopes = await this.debugTokenScopes(
          pageAccessToken,
        ).catch(() => null);
        this.logger.error(
          `Facebook comment permission denied. Token scopes from /debug_token: ${
            grantedScopes
              ? JSON.stringify(grantedScopes)
              : '<debug_token call failed>'
          }`,
        );
        const hasEngagement = grantedScopes?.includes(
          'pages_manage_engagement',
        );
        const hint = hasEngagement
          ? 'Token DOES have pages_manage_engagement — verify the user has admin/editor role on the Page.'
          : 'Token is MISSING pages_manage_engagement. Enable it in Meta App Console (Permissions and Features) and reconnect the Facebook channel.';
        throw new Error(`Facebook comment post failed: ${reason}. ${hint}`);
      }

      throw new Error(`Facebook comment post failed: ${reason}`);
    }

    const data = (await response.json()) as { id?: string };
    if (!data.id) {
      throw new Error('Facebook returned no comment ID');
    }
    return { commentId: data.id };
  }

  /**
   * Inspects a Facebook access token via `/debug_token` and returns the
   * list of scopes (granular_scopes + legacy `scopes`) it carries.
   * Used for diagnostics when a Graph API call fails with a permission error.
   */
  private async debugTokenScopes(accessToken: string): Promise<string[]> {
    const url = new URL(`${this.graphApiUrl}/debug_token`);
    url.searchParams.set('input_token', accessToken);
    url.searchParams.set('access_token', accessToken);
    const res = await fetch(url.toString());
    if (!res.ok) return [];
    const data = (await res.json()) as {
      data?: {
        scopes?: string[];
        granular_scopes?: Array<{ scope: string }>;
      };
    };
    const flat = new Set<string>();
    for (const s of data?.data?.scopes ?? []) flat.add(s);
    for (const g of data?.data?.granular_scopes ?? []) flat.add(g.scope);
    return Array.from(flat);
  }

  // ==========================================================================
  // Inbox — fetch comments / reply to a comment
  // ==========================================================================

  /**
   * Fetch comments on a Page post (top-level + nested replies).
   * Returns FLAT — nested replies have `parent.id` pointing at the parent.
   *
   * Required scopes: pages_read_user_content (added 2026-05).
   */
  async fetchPostComments(
    pageAccessToken: string,
    postId: string,
    since?: Date,
  ): Promise<FacebookComment[]> {
    const out: FacebookComment[] = [];
    const rootIds: string[] = [];
    let nextUrl: string | null = this.buildCommentsUrl(
      postId,
      pageAccessToken,
      since,
    );

    // Cap at 5 pages to bound quota; Pages with massive comment counts are rare.
    for (let i = 0; i < 5 && nextUrl; i++) {
      const res = await fetch(nextUrl);
      if (!res.ok) {
        const errText = await res.text();
        // A single object that does not expose /comments (FB Stories, certain
        // Reel formats, deleted posts, or a PostTarget holding an id whose
        // object type has no `comments` edge) must not crash the whole
        // channel's poll. Which Meta errors mean that now lives in
        // `nonCommentableReason` — the Instagram service had a byte-identical
        // copy of the check, so one of them would have drifted.
        //
        // Thrown, not swallowed: "no comments" and "no comments edge" look
        // identical to the caller, and only one of them is worth asking about
        // again. One Story was polled 20,169 times in seven days because this
        // returned an empty array. The inbox adapter records it and stops.
        const nonCommentable = nonCommentableReason(res.status, errText);
        if (nonCommentable) {
          throw new NonCommentableMediaError(postId, nonCommentable);
        }
        this.logger.error(`Facebook fetchPostComments failed: ${errText}`);
        throw new Error(`Facebook fetchPostComments failed: ${res.status}`);
      }
      const data = (await res.json()) as {
        data?: FacebookCommentRaw[];
        paging?: { next?: string };
      };

      for (const raw of data.data ?? []) {
        out.push(this.toFacebookComment(raw, null));
        rootIds.push(raw.id);
      }
      nextUrl = data.paging?.next ?? null;
    }

    // Phase 2: per-root call to fetch nested replies. FB's UI flattens to
    // depth-2 visually, but in the API each reply still records its actual
    // parent — so "reply to a reply" lives under the inner reply's edge,
    // not the root's. We have to walk one level deeper (BFS, depth-cap 3)
    // to catch them all. Without this, replies-to-replies (the user's
    // "Hello" replying to "Hii" case) are silently dropped and their
    // likeCount never refreshes.
    //
    // No `since` filter — replies' `like_count` changes over time and
    // `since` (filters by `created_time`) would freeze old likeCount in DB.
    // Full re-fetch per cycle is the only reliable way to keep likes current.
    const MAX_NESTED_DEPTH = 3;
    for (const rootId of rootIds) {
      try {
        const queue: { id: string; depth: number }[] = [
          { id: rootId, depth: 0 },
        ];
        const visited = new Set<string>([rootId]);
        while (queue.length > 0) {
          const { id, depth } = queue.shift()!;
          if (depth >= MAX_NESTED_DEPTH) continue;
          const replies = await this.fetchCommentReplies(pageAccessToken, id);
          for (const reply of replies) {
            if (visited.has(reply.id)) continue;
            visited.add(reply.id);
            out.push(this.toFacebookComment(reply, id));
            queue.push({ id: reply.id, depth: depth + 1 });
          }
        }
      } catch (err) {
        this.logger.warn(
          `Facebook fetchCommentReplies failed for ${rootId}: ${(err as Error).message}`,
        );
      }
    }

    return out;
  }

  /**
   * Pull every nested reply under a top-level comment via the dedicated
   * `/{comment-id}/comments` endpoint. Reliable pagination, returns every
   * requested field — unlike the parent-level expansion which silently
   * truncates and drops sub-fields.
   */
  private async fetchCommentReplies(
    pageAccessToken: string,
    commentId: string,
  ): Promise<FacebookCommentRaw[]> {
    const out: FacebookCommentRaw[] = [];
    const url = new URL(`${this.graphApiUrl}/${commentId}/comments`);
    url.searchParams.set('access_token', pageAccessToken);
    url.searchParams.set(
      'fields',
      [
        'id',
        'message',
        'created_time',
        'like_count',
        'from{id,name,picture}',
        'parent{id}',
      ].join(','),
    );
    url.searchParams.set('limit', '100');

    let nextUrl: string | null = url.toString();
    for (let i = 0; i < 3 && nextUrl; i++) {
      const res = await fetch(nextUrl);
      if (!res.ok) {
        const errText = await res.text();
        if (
          res.status === 400 &&
          (/code"\s*:\s*100/.test(errText) ||
            /nonexisting field/i.test(errText))
        ) {
          return out;
        }
        throw new Error(`FB replies fetch failed: ${res.status} ${errText}`);
      }
      const data = (await res.json()) as {
        data?: FacebookCommentRaw[];
        paging?: { next?: string };
      };
      if (data.data?.length) out.push(...data.data);
      nextUrl = data.paging?.next ?? null;
    }
    return out;
  }

  private buildCommentsUrl(
    postId: string,
    pageAccessToken: string,
    _since?: Date,
  ): string {
    const url = new URL(`${this.graphApiUrl}/${postId}/comments`);
    url.searchParams.set('access_token', pageAccessToken);
    url.searchParams.set(
      'fields',
      [
        'id',
        'message',
        'created_time',
        'like_count',
        'from{id,name,picture}',
        // Note: deliberately NOT requesting nested via `comments.limit(N){...}`.
        // FB's expansion silently caps + drops fields on the sub-edge. We
        // fetch each root's replies via a separate /{comment-id}/comments
        // call instead (see fetchCommentReplies).
      ].join(','),
    );
    url.searchParams.set('limit', '100');
    // NOTE: `since` filter intentionally NOT applied. FB Graph's `since` is
    // a `created_time` filter — it excludes existing comments whose likes
    // might have changed, leaving their stale likeCount in our DB forever.
    // For Phase 1 (low-volume) full re-fetch every poll is fine. For high-
    // volume Pages, a smarter scheme (recent-N refresh + paginate older)
    // can replace this in Phase 2.
    return url.toString();
  }

  private toFacebookComment(
    raw: FacebookCommentRaw,
    parentIdOverride: string | null,
  ): FacebookComment {
    return {
      id: raw.id,
      parentId: parentIdOverride ?? raw.parent?.id ?? null,
      message: raw.message ?? '',
      createdAt: new Date(raw.created_time),
      likeCount: raw.like_count ?? 0,
      author: {
        id: raw.from?.id ?? '',
        name: raw.from?.name ?? '',
        pictureUrl: raw.from?.picture?.data?.url,
      },
    };
  }

  /**
   * Activate webhook delivery for this Page.
   *
   * App-level webhook config in Meta Dashboard is NOT enough — each Page must
   * also POST to its `/subscribed_apps` to opt in. Without this call Meta
   * never delivers events for the Page even though the App has the field
   * subscription enabled in the dashboard.
   *
   * Idempotent — safe to call repeatedly.
   */
  async subscribePageToWebhooks(
    pageId: string,
    pageAccessToken: string,
    fields: string[] = ['feed'],
  ): Promise<{ success: boolean }> {
    const url = new URL(`${this.graphApiUrl}/${pageId}/subscribed_apps`);
    url.searchParams.set('access_token', pageAccessToken);
    url.searchParams.set('subscribed_fields', fields.join(','));

    const res = await fetch(url.toString(), { method: 'POST' });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(
        `FB subscribePageToWebhooks failed for ${pageId}: ${err}`,
      );
      throw new Error(`FB webhook subscription failed: ${res.status} ${err}`);
    }
    const data = (await res.json()) as { success?: boolean };
    this.logger.log(
      `FB Page ${pageId} subscribed to webhook fields [${fields.join(',')}]`,
    );
    return { success: data.success ?? true };
  }

  /**
   * Reply to an existing comment (nested under it).
   * Uses POST /{comment-id}/comments — same shape as top-level commenting,
   * but the target is a comment id, not a post id.
   */
  async replyToComment(
    pageAccessToken: string,
    parentCommentId: string,
    message: string,
  ): Promise<{ commentId: string }> {
    const url = new URL(`${this.graphApiUrl}/${parentCommentId}/comments`);
    url.searchParams.set('access_token', pageAccessToken);

    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });

    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`Facebook replyToComment failed: ${err}`);
      throw new Error(`Facebook replyToComment failed: ${res.status} ${err}`);
    }

    const data = (await res.json()) as { id?: string };
    if (!data.id) throw new Error('Facebook returned no reply id');
    return { commentId: data.id };
  }

  // ==========================================================================
  // Messenger DM — Phase 2.1.fb-impl
  // ==========================================================================

  /**
   * Resolve a Messenger user (PSID) to their public profile. Used by the
   * webhook handler to enrich author info on inbound DMs (the webhook payload
   * only contains the PSID — name + picture have to be fetched separately).
   *
   * Endpoint: GET /<psid>?fields=name,first_name,last_name,profile_pic
   *   &access_token=<page-token>
   *
   * Page-scoped: the PSID is only readable by the page that received the DM.
   * Returns null on failure (e.g. user blocked, deleted, restricted) — caller
   * persists the row with handle/name=null and we'll surface "Unknown" in UI.
   */
  async getMessengerUserProfile(
    psid: string,
    pageAccessToken: string,
  ): Promise<{
    name: string | null;
    firstName: string | null;
    profilePictureUrl: string | null;
  } | null> {
    try {
      const url = new URL(`${this.graphApiUrl}/${psid}`);
      url.searchParams.set('fields', 'name,first_name,last_name,profile_pic');
      url.searchParams.set('access_token', pageAccessToken);

      const res = await fetch(url.toString());
      if (!res.ok) {
        const err = await res.text();
        this.logger.warn(
          `Messenger getUserProfile failed for psid=${psid}: ${res.status} ${err}`,
        );
        return null;
      }
      const data = (await res.json()) as {
        name?: string;
        first_name?: string;
        profile_pic?: string;
      };
      return {
        name: data.name ?? null,
        firstName: data.first_name ?? null,
        profilePictureUrl: data.profile_pic ?? null,
      };
    } catch (err) {
      this.logger.warn(
        `Messenger getUserProfile threw for psid=${psid}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Fetch a comment author's profile picture URL.
   *
   * The FB `feed` comment webhook payload carries only `from.{id,name}` — no
   * picture — so realtime, webhook-ingested comments would render without an
   * avatar. Polling gets the picture via `from{picture}` on the comment edge;
   * this mirrors that with a single `GET /{comment-id}?fields=from{picture}`
   * so both paths surface the same avatar. Best-effort: returns null on any
   * failure and the caller keeps the null (UI falls back to initials).
   */
  async getCommentAuthorPicture(
    commentId: string,
    pageAccessToken: string,
  ): Promise<string | null> {
    try {
      const url = new URL(`${this.graphApiUrl}/${commentId}`);
      url.searchParams.set('fields', 'from{picture}');
      url.searchParams.set('access_token', pageAccessToken);

      const res = await fetch(url.toString());
      if (!res.ok) {
        const err = await res.text();
        this.logger.warn(
          `getCommentAuthorPicture failed for comment=${commentId}: ${res.status} ${err}`,
        );
        return null;
      }
      const data = (await res.json()) as {
        from?: { picture?: { data?: { url?: string } } };
      };
      return data.from?.picture?.data?.url ?? null;
    } catch (err) {
      this.logger.warn(
        `getCommentAuthorPicture threw for comment=${commentId}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * List Messenger conversations on this Page.
   *
   * Endpoint: GET /<page-id>/conversations
   *   ?platform=messenger
   *   &fields=participants,updated_time,unread_count,
   *           messages.limit(1){message,from,created_time,id}
   *
   * Returns one DmConversationSummary per thread. Our internal conversation_id
   * is derived from `<pageId>:<otherPartyPsid>` (the non-page participant).
   */
  async listMessengerConversations(
    pageId: string,
    pageAccessToken: string,
    _since?: Date,
  ): Promise<DmConversationSummary[]> {
    const url = new URL(`${this.graphApiUrl}/${pageId}/conversations`);
    url.searchParams.set('platform', 'messenger');
    url.searchParams.set(
      'fields',
      'participants,updated_time,unread_count,messages.limit(1){message,from,created_time,id}',
    );
    url.searchParams.set('limit', '50');
    url.searchParams.set('access_token', pageAccessToken);

    const res = await fetch(url.toString());
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(
        `Messenger listConversations failed for page=${pageId}: ${err}`,
      );
      throw new Error(`Messenger listConversations failed: ${res.status}`);
    }

    const data = (await res.json()) as {
      data?: Array<{
        id: string;
        participants?: { data: { id: string; name?: string }[] };
        updated_time?: string;
        unread_count?: number;
        messages?: {
          data: Array<{
            id: string;
            message?: string;
            created_time?: string;
            from?: { id: string; name?: string };
          }>;
        };
      }>;
    };

    const summaries: DmConversationSummary[] = [];
    for (const thread of data.data ?? []) {
      const participants = thread.participants?.data ?? [];
      const otherParty = participants.find((p) => p.id !== pageId);
      if (!otherParty) continue;

      const conversationId = `${pageId}:${otherParty.id}`;
      const lastMessageEntry = thread.messages?.data?.[0];

      summaries.push({
        conversationId,
        participant: {
          platformId: otherParty.id,
          handle: otherParty.name ?? undefined,
          displayName: otherParty.name ?? undefined,
        },
        lastMessageText: lastMessageEntry?.message ?? '',
        lastMessageAt: lastMessageEntry?.created_time
          ? new Date(lastMessageEntry.created_time)
          : thread.updated_time
            ? new Date(thread.updated_time)
            : new Date(),
        lastMessageFromMe: lastMessageEntry?.from?.id === pageId,
        unreadCount: thread.unread_count ?? 0,
        metadata: { thread_id: thread.id },
      });
    }
    return summaries;
  }

  /**
   * Fetch messages in a Messenger conversation (for backfill / initial sync).
   * The conversation_id is `<pageId>:<otherPartyPsid>` — we first resolve the
   * thread_id via `/<page>/conversations?user_id=<psid>`, then list messages.
   */
  async fetchMessengerThread(
    pageId: string,
    pageAccessToken: string,
    conversationId: string,
    _since?: Date,
  ): Promise<FetchedDm[]> {
    const [, otherPartyId] = conversationId.split(':');
    if (!otherPartyId) {
      throw new Error(`Invalid Messenger conversation id: ${conversationId}`);
    }

    // 1) Resolve thread_id from the other party's PSID.
    const lookupUrl = new URL(`${this.graphApiUrl}/${pageId}/conversations`);
    lookupUrl.searchParams.set('platform', 'messenger');
    lookupUrl.searchParams.set('user_id', otherPartyId);
    lookupUrl.searchParams.set('fields', 'id');
    lookupUrl.searchParams.set('access_token', pageAccessToken);

    const lookupRes = await fetch(lookupUrl.toString());
    if (!lookupRes.ok) {
      throw new Error(
        `Messenger thread lookup failed: ${lookupRes.status} ${await lookupRes.text()}`,
      );
    }
    const lookupData = (await lookupRes.json()) as {
      data?: { id: string }[];
    };
    const threadId = lookupData.data?.[0]?.id;
    if (!threadId) return [];

    // 2) Fetch messages in that thread.
    // `attachments` field surfaces image/video/audio attached to a message —
    // each entry has mime_type + image_data.url (for images) or file_url.
    const msgUrl = new URL(`${this.graphApiUrl}/${threadId}/messages`);
    msgUrl.searchParams.set(
      'fields',
      'id,message,from,to,created_time,attachments{id,mime_type,name,image_data,video_data,file_url}',
    );
    msgUrl.searchParams.set('limit', '100');
    msgUrl.searchParams.set('access_token', pageAccessToken);

    const msgRes = await fetch(msgUrl.toString());
    if (!msgRes.ok) {
      throw new Error(
        `Messenger thread fetch failed: ${msgRes.status} ${await msgRes.text()}`,
      );
    }
    const msgData = (await msgRes.json()) as {
      data?: Array<{
        id: string;
        message?: string;
        created_time?: string;
        from?: { id: string; name?: string };
        attachments?: {
          data?: Array<{
            id?: string;
            mime_type?: string;
            name?: string;
            image_data?: { url?: string; preview_url?: string };
            video_data?: { url?: string; preview_url?: string };
            file_url?: string;
          }>;
        };
      }>;
    };

    const messages: FetchedDm[] = [];
    for (const m of msgData.data ?? []) {
      const fromMe = m.from?.id === pageId;

      // Phase 2.3 — map FB attachment shapes to our DmAttachment normalized form.
      const attachments = (m.attachments?.data ?? [])
        .map((a) => {
          const mime = a.mime_type ?? '';
          const url =
            a.image_data?.url ?? a.video_data?.url ?? a.file_url ?? '';
          if (!url) return null;
          const kind: 'image' | 'video' | 'audio' | 'file' = mime.startsWith(
            'image/',
          )
            ? 'image'
            : mime.startsWith('video/')
              ? 'video'
              : mime.startsWith('audio/')
                ? 'audio'
                : 'file';
          return {
            kind,
            url,
            contentType: mime || undefined,
            thumbnailUrl:
              a.image_data?.preview_url ?? a.video_data?.preview_url,
            // Graph's own file name (documents carry one, photos do not).
            name: a.name ?? null,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      messages.push({
        conversationId,
        platformItemId: m.id,
        author: fromMe
          ? null
          : {
              platformId: m.from?.id ?? otherPartyId,
              handle: m.from?.name ?? undefined,
              displayName: m.from?.name ?? undefined,
            },
        text: m.message ?? '',
        platformCreatedAt: m.created_time
          ? new Date(m.created_time)
          : new Date(),
        fromMe,
        attachments: attachments.length > 0 ? attachments : undefined,
      });
    }
    return messages;
  }

  /**
   * Send a Messenger DM. Standard messaging mode — only valid inside the
   * 24h window since the user's last message. Outside that window FB returns
   * error code 10 / subcode 2018278; the InboxService's window check should
   * prevent reaching this method, but we still surface FB's error verbatim.
   *
   * Endpoint: POST /me/messages?access_token=<page-token>
   *   body: { recipient: { id: psid }, message: { text },
   *           messaging_type: 'RESPONSE' }
   */
  /**
   * Delete a Facebook comment. Requires the comment to have been authored by
   * the page (i.e. `from.id === pageId`) — Graph API rejects otherwise with
   * "(#200) Comments cannot be removed by this user". Phase 2.3.
   *
   * Endpoint: DELETE /{comment-id}?access_token=PAGE_TOKEN
   */
  async deleteComment(
    pageAccessToken: string,
    commentId: string,
  ): Promise<boolean> {
    const url = new URL(`${this.graphApiUrl}/${commentId}`);
    url.searchParams.set('access_token', pageAccessToken);
    const res = await fetch(url.toString(), { method: 'DELETE' });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`FB deleteComment failed: ${err}`);
      throw new Error(`Facebook delete failed: ${res.status} ${err}`);
    }
    return true;
  }

  /**
   * Like (or unlike) a comment as the Page.
   * Endpoint: POST / DELETE /{comment-id}/likes (Page token, pages_manage_engagement)
   * https://developers.facebook.com/docs/graph-api/reference/object/likes/
   */
  async setCommentLike(
    pageAccessToken: string,
    commentId: string,
    liked: boolean,
  ): Promise<void> {
    const url = new URL(`${this.graphApiUrl}/${commentId}/likes`);
    url.searchParams.set('access_token', pageAccessToken);
    const res = await fetch(url.toString(), {
      method: liked ? 'POST' : 'DELETE',
    });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`FB setCommentLike failed: ${err}`);
      throw new Error(`Facebook like failed: ${res.status} ${err}`);
    }
  }

  /**
   * Hide (or unhide) a comment on the Page's post.
   * Endpoint: POST /{comment-id} with is_hidden
   * https://developers.facebook.com/docs/graph-api/reference/comment/
   */
  async setCommentHidden(
    pageAccessToken: string,
    commentId: string,
    hidden: boolean,
  ): Promise<void> {
    const url = new URL(`${this.graphApiUrl}/${commentId}`);
    url.searchParams.set('access_token', pageAccessToken);
    url.searchParams.set('is_hidden', String(hidden));
    const res = await fetch(url.toString(), { method: 'POST' });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`FB setCommentHidden failed: ${err}`);
      throw new Error(`Facebook hide failed: ${res.status} ${err}`);
    }
  }

  /**
   * Private reply: a Messenger message addressed to a comment, allowed once
   * per comment within 7 days.
   * https://developers.facebook.com/docs/messenger-platform/discovery/private-replies/
   */
  async sendPrivateReply(
    pageId: string,
    pageAccessToken: string,
    commentId: string,
    text: string,
  ): Promise<{ recipientId: string | null; messageId: string | null }> {
    const url = new URL(`${this.graphApiUrl}/${pageId}/messages`);
    url.searchParams.set('access_token', pageAccessToken);
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { comment_id: commentId },
        message: { text },
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`FB private reply failed: ${err}`);
      throw new Error(`Facebook private reply failed: ${res.status} ${err}`);
    }
    const data = (await res.json()) as {
      message_id?: string;
      recipient_id?: string;
    };
    // The message is delivered. A missing recipient or message id must never
    // turn that into a failure: the caller degrades (no DM row / no
    // conversation id yet) and the webhook echo fills the gap.
    if (!data.recipient_id || !data.message_id) {
      this.logger.warn(
        'Facebook private reply accepted without ' +
          (data.recipient_id ? 'a message_id' : 'a recipient_id'),
      );
    }
    return {
      recipientId: data.recipient_id ?? null,
      messageId: data.message_id ?? null,
    };
  }

  /**
   * Unsend a Facebook Messenger message. Meta's Send API supports unsending
   * via `/me/messages` with `message: { unsend: { mid } }`. The window is
   * platform-enforced (~24h for some accounts, less for others). Phase 2.3.
   */
  async unsendMessengerMessage(
    pageAccessToken: string,
    recipientPsid: string,
    messageId: string,
  ): Promise<boolean> {
    const url = new URL(`${this.graphApiUrl}/me/messages`);
    url.searchParams.set('access_token', pageAccessToken);
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientPsid },
        message: { unsend: { mid: messageId } },
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`FB unsendMessage failed: ${err}`);
      throw new Error(
        `Failed to unsend Messenger message: ${res.status} ${err}`,
      );
    }
    return true;
  }

  /**
   * Set the Page's reaction on a Messenger message (`sender_action: react`),
   * or remove it (`unreact`, payload with the message id only) when `emoji`
   * is null. Repeating `react` with another emoji replaces ours.
   * https://developers.facebook.com/docs/messenger-platform/send-messages/sender-actions
   */
  async setMessengerReaction(
    pageAccessToken: string,
    recipientPsid: string,
    messageId: string,
    emoji: string | null,
  ): Promise<void> {
    const url = new URL(`${this.graphApiUrl}/me/messages`);
    url.searchParams.set('access_token', pageAccessToken);
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientPsid },
        sender_action: emoji ? 'react' : 'unreact',
        payload: emoji
          ? { message_id: messageId, reaction: emoji }
          : { message_id: messageId },
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`Messenger reaction failed: ${err}`);
      throw new Error(`Messenger reaction failed: ${res.status} ${err}`);
    }
  }

  async sendMessengerMessage(
    pageId: string,
    pageAccessToken: string,
    recipientPsid: string,
    text: string,
    /** Meta's id of the message this one quotes; omitted = no quote. */
    replyToMid?: string,
  ): Promise<CreatedDm> {
    const url = new URL(`${this.graphApiUrl}/me/messages`);
    url.searchParams.set('access_token', pageAccessToken);

    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientPsid },
        message: { text },
        messaging_type: 'RESPONSE',
        // Top-level, beside `message`, per the Send API's "Send a reply to a
        // message" sample; nested inside `message` it is not read.
        ...(replyToMid ? { reply_to: { mid: replyToMid } } : {}),
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`Messenger send failed: ${err}`);
      throw new Error(`Messenger send failed: ${res.status} ${err}`);
    }

    const data = (await res.json()) as {
      message_id?: string;
      recipient_id?: string;
    };
    if (!data.message_id) {
      throw new Error('Messenger send: no message_id returned');
    }

    // FB's send response doesn't include a timestamp; use server now. The
    // echo webhook will follow shortly with the canonical timestamp and our
    // upsert merges them via the unique (channel, platform_item_id) constraint.
    return {
      conversationId: `${pageId}:${recipientPsid}`,
      platformItemId: data.message_id,
      text,
      platformCreatedAt: new Date(),
    };
  }

  /**
   * Send a Messenger message with a media attachment (image / video / audio /
   * file). Meta supports passing a public URL via attachment.payload.url so
   * we don't have to upload bytes — R2's public URL is sufficient.
   *
   * One attachment per message (Meta's API constraint); for multiple, the
   * caller sends multiple Messenger messages.
   *
   * Phase 2.3.
   */
  // ==========================================================================
  // Ads — page posts for boost picker
  // ==========================================================================

  /**
   * List recent FB Page posts suitable for boosting.
   * Returns the last `limit` posts with enough preview data for the
   * boost-wizard picker UI.
   *
   * Graph v21.0: GET /{pageId}/posts
   *   fields=id,message,created_time,full_picture,permalink_url,attachments{type}
   */
  async listPagePostsForBoost(
    pageId: string,
    pageAccessToken: string,
    limit = 25,
  ): Promise<
    {
      id: string;
      message?: string;
      createdTime: string;
      fullPicture?: string;
      permalinkUrl?: string;
      attachmentsType?: string;
    }[]
  > {
    const url = new URL(
      'https://graph.facebook.com/v21.0/' + pageId + '/posts',
    );
    url.searchParams.set('access_token', pageAccessToken);
    url.searchParams.set(
      'fields',
      'id,message,created_time,full_picture,permalink_url,attachments{type}',
    );
    url.searchParams.set('limit', String(limit));

    const res = await fetch(url.toString());
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      const reason = err?.error?.message ?? `HTTP ${res.status}`;
      this.logger.error(
        `listPagePostsForBoost failed for page ${pageId}: ${reason}`,
      );
      throw new BadRequestException(`Failed to fetch page posts: ${reason}`);
    }

    const data = (await res.json()) as {
      data?: Array<{
        id: string;
        message?: string;
        created_time?: string;
        full_picture?: string;
        permalink_url?: string;
        attachments?: { data?: Array<{ type?: string }> };
      }>;
    };

    return (data.data ?? []).map((post) => ({
      id: post.id,
      message: post.message,
      createdTime: post.created_time ?? '',
      fullPicture: post.full_picture,
      permalinkUrl: post.permalink_url,
      attachmentsType: post.attachments?.data?.[0]?.type,
    }));
  }

  async sendMessengerAttachmentMessage(
    pageId: string,
    pageAccessToken: string,
    recipientPsid: string,
    attachment: {
      kind: 'image' | 'video' | 'audio' | 'file';
      url: string;
    },
    text?: string,
    /** Quoted by the attachment only: the follow-up text is not a reply. */
    replyToMid?: string,
  ): Promise<CreatedDm> {
    const url = new URL(`${this.graphApiUrl}/me/messages`);
    url.searchParams.set('access_token', pageAccessToken);

    // FB's attachment.type taxonomy is: image | video | audio | file
    const fbType = attachment.kind;

    // If text is provided, FB requires it as a separate message. Send the
    // attachment first; the text-only message can follow via the caller.
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientPsid },
        message: {
          attachment: {
            type: fbType,
            payload: { url: attachment.url, is_reusable: false },
          },
        },
        messaging_type: 'RESPONSE',
        ...(replyToMid ? { reply_to: { mid: replyToMid } } : {}),
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`Messenger attachment send failed: ${err}`);
      throw new Error(`Messenger attachment send failed: ${res.status} ${err}`);
    }

    const data = (await res.json()) as { message_id?: string };
    if (!data.message_id) {
      throw new Error('Messenger attachment send: no message_id returned');
    }

    // Optional accompanying text — send as a second message right away. Its
    // id is an alias of the attachment's, which the row is stored under.
    let textMid: string | null = null;
    if (text && text.trim()) {
      const sent = await this.sendMessengerMessage(
        pageId,
        pageAccessToken,
        recipientPsid,
        text.trim(),
      );
      textMid = sent.platformItemId;
    }

    return {
      conversationId: `${pageId}:${recipientPsid}`,
      platformItemId: data.message_id,
      text: text ?? '',
      platformCreatedAt: new Date(),
      ...(textMid ? { platformAliasIds: [textMid] } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Facebook comment shapes
// ---------------------------------------------------------------------------

export interface FacebookCommentRaw {
  id: string;
  message?: string;
  created_time: string;
  like_count?: number;
  /** Number of nested replies under this comment — used by the poller to
   *  decide whether to make a follow-up /{comment-id}/comments call. */
  comment_count?: number;
  from?: { id?: string; name?: string; picture?: { data?: { url?: string } } };
  parent?: { id: string };
  comments?: { data: FacebookCommentRaw[] };
}

export interface FacebookComment {
  id: string;
  parentId: string | null;
  message: string;
  createdAt: Date;
  likeCount: number;
  author: {
    id: string;
    name: string;
    pictureUrl?: string;
  };
}
