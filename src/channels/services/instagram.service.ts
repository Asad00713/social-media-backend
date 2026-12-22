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

export interface InstagramUser {
  id: string;
  /**
   * The Instagram professional account ID (`user_id` on the /me endpoint).
   * Per Meta's docs this is the value that arrives as `entry.id` in webhook
   * notifications — distinct from `id`, which is the app-scoped ID that Graph
   * read/publish calls use. We store this so the webhook handler can resolve
   * the channel from an incoming event. May be undefined for legacy callers
   * that did not request the field.
   */
  userId?: string;
  username: string;
  name: string;
  profilePictureUrl: string | null;
  followersCount: number;
  followsCount: number;
  mediaCount: number;
  biography: string | null;
  website: string | null;
}

export interface InstagramMedia {
  id: string;
  caption: string | null;
  mediaType: 'IMAGE' | 'VIDEO' | 'CAROUSEL_ALBUM';
  mediaUrl: string | null;
  thumbnailUrl: string | null;
  permalink: string;
  timestamp: string;
  likeCount: number;
  commentsCount: number;
}

export interface InstagramInsights {
  impressions: number;
  reach: number;
  profileViews: number;
  websiteClicks: number;
}

/**
 * A user tagged on a post, as `user_tags` wants them.
 *
 * `x`/`y` are fractions of the image with the origin at the top-left.
 * Meta requires them for images and treats them as optional for stories,
 * so they are optional here and defaulted where required.
 */
export interface InstagramUserTag {
  username: string;
  x?: number;
  y?: number;
}

/**
 * The post-level settings an Instagram container accepts.
 *
 * Eligibility is NOT uniform, and these types encode it rather than
 * leaving it to a comment:
 * - `collaborators`: feed image, Reels and carousels only — max 3, never
 *   on a story.
 * - `shareToFeed` and `coverUrl`: Reels only.
 * - `locationId`: a PAGE id, not a place name.
 *
 * On a carousel the split is asymmetric: `collaborators` and
 * `location_id` go on the PARENT container, `user_tags` on each item.
 */
export interface InstagramPostSettings {
  userTags?: InstagramUserTag[];
  locationId?: string;
  /**
   * Self-disclosure that the media was made with AI (`is_ai_generated`).
   *
   * Meta documents it for both Instagram API with Instagram Login and with
   * Facebook Login. On a carousel only the PARENT takes it - setting it on
   * a child is an error - and it is only ever sent when true: an absent
   * parameter already means "not disclosed".
   */
  isAiGenerated?: boolean;
}

/** What a feed image, Reel or carousel parent takes on top of the above. */
export interface InstagramFeedSettings extends InstagramPostSettings {
  collaborators?: string[];
  /**
   * `alt_text` - "Alternative text, up to 1000 character, for an image.
   * Only supported on a single image or image media in a carousel. Reels and
   * stories are not supported." (IG User Media reference). Read ONLY by the
   * single-image create; a carousel takes it per item, never on the parent.
   */
  altText?: string;
}

/** Instagram's cap on `alt_text` (IG User Media reference: 1000). */
export const INSTAGRAM_ALT_TEXT_MAX_CHARS = 1000;

/**
 * The most items one carousel takes: 20.
 *
 * Content Publishing guide, Limitations: "Carousels are limited to 20
 * images, videos, or a mix of the two." The IG User Media reference says
 * the same of `children`: "An array of up to 20 container IDs". This was
 * 10, Meta's old limit, so items 11 to 20 were refused here although
 * Instagram would have published them.
 */
export const INSTAGRAM_CAROUSEL_MAX_ITEMS = 20;

/** Reels only. */
export interface InstagramReelSettings extends InstagramFeedSettings {
  shareToFeed?: boolean;
  coverUrl?: string;
  /**
   * The cover frame as a time into the video, in MILLISECONDS
   * (`thumb_offset`). Meta: the default is 0, and `cover_url` wins when
   * both are sent - the composer only ever sends this one.
   */
  thumbOffset?: number;
  /**
   * What to call the Reel's own audio (`audio_name`). Meta allows one
   * rename, either at creation or later from the audio page, so setting it
   * here spends it.
   */
  audioName?: string;
}

/** Instagram's own cap on collaborators per post. */
const MAX_COLLABORATORS = 3;

/** Where a tag sits when nothing placed it — the middle of the image. */
const DEFAULT_TAG_POSITION = 0.5;

/**
 * Writes the settings into a form-urlencoded container body under
 * Instagram's own names.
 *
 * These containers post `application/x-www-form-urlencoded`, so every
 * value is a string. `user_tags` is a JSON array serialised into one
 * parameter — `URLSearchParams` percent-encodes it, which is the encoding
 * Meta's reference spells out by hand.
 *
 * `requireCoordinates` is true for images, where Meta makes `x` required:
 * a tag without one is rejected, so an unplaced tag is centred rather
 * than failing the post.
 */
function applyUserTags(
  params: URLSearchParams,
  userTags: InstagramUserTag[] | undefined,
  requireCoordinates: boolean,
): void {
  const tags = (userTags ?? []).filter((t) => t?.username?.trim());
  if (tags.length === 0) return;

  params.set(
    'user_tags',
    JSON.stringify(
      tags.map((tag) => {
        const entry: Record<string, unknown> = {
          username: tag.username.trim().replace(/^@/, ''),
        };
        if (requireCoordinates) {
          entry.x = tag.x ?? DEFAULT_TAG_POSITION;
          entry.y = tag.y ?? DEFAULT_TAG_POSITION;
        } else {
          if (tag.x !== undefined) entry.x = tag.x;
          if (tag.y !== undefined) entry.y = tag.y;
        }
        return entry;
      }),
    ),
  );
}

/** The post-level settings, for whichever container owns them. */
function applySettings(
  params: URLSearchParams,
  settings: InstagramReelSettings | undefined,
  options: { requireCoordinates: boolean; isReel?: boolean },
): void {
  if (!settings) return;

  applyUserTags(params, settings.userTags, options.requireCoordinates);

  if (settings.locationId) params.set('location_id', settings.locationId);

  if (settings.isAiGenerated === true) params.set('is_ai_generated', 'true');

  const collaborators = (settings.collaborators ?? [])
    .map((c) => c.trim().replace(/^@/, ''))
    .filter(Boolean)
    .slice(0, MAX_COLLABORATORS);
  if (collaborators.length > 0) {
    params.set('collaborators', JSON.stringify(collaborators));
  }

  // Reels only — a VIDEO or IMAGE container carrying either is rejected.
  if (!options.isReel) return;

  if (settings.coverUrl) params.set('cover_url', settings.coverUrl);

  // Milliseconds, as a whole number: the form is all strings, and a
  // fractional or negative offset is not a frame.
  if (
    typeof settings.thumbOffset === 'number' &&
    Number.isFinite(settings.thumbOffset) &&
    settings.thumbOffset >= 0
  ) {
    params.set('thumb_offset', String(Math.round(settings.thumbOffset)));
  }

  const audioName = settings.audioName?.trim();
  if (audioName) params.set('audio_name', audioName);

  // Sent either way, unlike a disclosure: `false` is a real instruction
  // that keeps the reel OUT of the feed, so omitting it is not the same
  // as setting it.
  if (settings.shareToFeed !== undefined) {
    params.set('share_to_feed', String(settings.shareToFeed));
  }
}

@Injectable()
export class InstagramService {
  private readonly logger = new Logger(InstagramService.name);
  private readonly graphApiUrl = 'https://graph.facebook.com/v18.0';
  private readonly instagramApiUrl = 'https://graph.instagram.com';
  /** One-shot guard so the token-scope diagnostic prints once per process. */
  private static debugTokenLoggedOnce = false;

  // Instagram aspect ratio limits
  private readonly MIN_ASPECT_RATIO = 0.8; // 4:5 portrait
  private readonly MAX_ASPECT_RATIO = 1.91; // 1.91:1 landscape
  private readonly ASPECT_RATIO_TOLERANCE = 0.01; // Allow small tolerance for rounding

  /**
   * Get image dimensions from URL by fetching headers or partial content
   */
  private async getImageDimensions(
    imageUrl: string,
  ): Promise<{ width: number; height: number }> {
    try {
      // Fetch the image to get dimensions
      const response = await fetchPublicMedia(imageUrl, {
        maxBytes: MAX_IMAGE_BYTES,
      });
      if (!response.ok) {
        throw new Error(`Failed to fetch image: ${response.status}`);
      }

      const buffer = await response.arrayBuffer();
      const uint8Array = new Uint8Array(buffer);

      // Try to parse dimensions from image headers (PNG, JPEG, GIF, WebP)
      const dimensions = this.parseImageDimensions(uint8Array);
      if (dimensions) {
        return dimensions;
      }

      throw new Error('Could not determine image dimensions');
    } catch (error) {
      this.logger.warn(
        `Failed to get image dimensions for ${imageUrl}: ${error}`,
      );
      throw new BadRequestException(
        `Failed to validate image dimensions. Please ensure the image URL is accessible and is a valid image format (JPEG, PNG, GIF, or WebP).`,
      );
    }
  }

  /**
   * Parse image dimensions from binary data (supports PNG, JPEG, GIF, WebP)
   */
  private parseImageDimensions(
    data: Uint8Array,
  ): { width: number; height: number } | null {
    // PNG: Check for PNG signature and parse IHDR chunk
    if (
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47
    ) {
      // PNG dimensions are at bytes 16-23 (width: 16-19, height: 20-23)
      const width =
        (data[16] << 24) | (data[17] << 16) | (data[18] << 8) | data[19];
      const height =
        (data[20] << 24) | (data[21] << 16) | (data[22] << 8) | data[23];
      return { width, height };
    }

    // JPEG: Look for SOF0/SOF2 marker
    if (data[0] === 0xff && data[1] === 0xd8) {
      let offset = 2;
      while (offset < data.length - 9) {
        if (data[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = data[offset + 1];
        // SOF0 (0xC0) or SOF2 (0xC2) contain dimensions
        if (marker === 0xc0 || marker === 0xc2) {
          const height = (data[offset + 5] << 8) | data[offset + 6];
          const width = (data[offset + 7] << 8) | data[offset + 8];
          return { width, height };
        }
        // Skip to next marker
        const length = (data[offset + 2] << 8) | data[offset + 3];
        offset += 2 + length;
      }
    }

    // GIF: Dimensions at bytes 6-9
    if (
      data[0] === 0x47 &&
      data[1] === 0x49 &&
      data[2] === 0x46 // "GIF"
    ) {
      const width = data[6] | (data[7] << 8);
      const height = data[8] | (data[9] << 8);
      return { width, height };
    }

    // WebP: Check for RIFF header and VP8 chunk
    if (
      data[0] === 0x52 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x46 && // "RIFF"
      data[8] === 0x57 &&
      data[9] === 0x45 &&
      data[10] === 0x42 &&
      data[11] === 0x50 // "WEBP"
    ) {
      // VP8L (lossless)
      if (
        data[12] === 0x56 &&
        data[13] === 0x50 &&
        data[14] === 0x38 &&
        data[15] === 0x4c
      ) {
        const bits =
          data[21] | (data[22] << 8) | (data[23] << 16) | (data[24] << 24);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        return { width, height };
      }
      // VP8X (extended)
      if (
        data[12] === 0x56 &&
        data[13] === 0x50 &&
        data[14] === 0x38 &&
        data[15] === 0x58
      ) {
        const width = 1 + (data[24] | (data[25] << 8) | (data[26] << 16));
        const height = 1 + (data[27] | (data[28] << 8) | (data[29] << 16));
        return { width, height };
      }
      // VP8 (lossy)
      if (
        data[12] === 0x56 &&
        data[13] === 0x50 &&
        data[14] === 0x38 &&
        data[15] === 0x20
      ) {
        const width = (data[26] | (data[27] << 8)) & 0x3fff;
        const height = (data[28] | (data[29] << 8)) & 0x3fff;
        return { width, height };
      }
    }

    return null;
  }

  /**
   * Validate aspect ratio for Instagram
   * Instagram allows aspect ratios between 4:5 (0.8) and 1.91:1 (1.91)
   */
  private validateAspectRatio(
    width: number,
    height: number,
    itemIndex?: number,
  ): void {
    const aspectRatio = width / height;
    const itemLabel = itemIndex !== undefined ? ` (item ${itemIndex + 1})` : '';

    if (aspectRatio < this.MIN_ASPECT_RATIO - this.ASPECT_RATIO_TOLERANCE) {
      throw new BadRequestException(
        `The aspect ratio is not supported${itemLabel}. Image is too tall (${aspectRatio.toFixed(2)}). ` +
          `Instagram requires aspect ratio between 4:5 (0.8) and 1.91:1 (1.91). ` +
          `Current dimensions: ${width}x${height}. Consider cropping the image to a supported ratio like 4:5 (portrait) or 1:1 (square).`,
      );
    }

    if (aspectRatio > this.MAX_ASPECT_RATIO + this.ASPECT_RATIO_TOLERANCE) {
      throw new BadRequestException(
        `The aspect ratio is not supported${itemLabel}. Image is too wide (${aspectRatio.toFixed(2)}). ` +
          `Instagram requires aspect ratio between 4:5 (0.8) and 1.91:1 (1.91). ` +
          `Current dimensions: ${width}x${height}. Consider cropping the image to a supported ratio like 1.91:1 (landscape) or 1:1 (square).`,
      );
    }
  }

  /**
   * Validate each carousel image's own aspect ratio is one Instagram
   * accepts (4:5 to 1.91:1). Ratios that differ from each other are fine.
   */
  private async validateCarouselAspectRatios(
    mediaItems: Array<{ type: 'IMAGE' | 'VIDEO'; url: string }>,
  ): Promise<void> {
    const imageItems = mediaItems.filter((item) => item.type === 'IMAGE');

    if (imageItems.length === 0) {
      return; // No images to validate
    }

    this.logger.log(`Validating aspect ratios for ${imageItems.length} images`);

    const dimensions: Array<{ width: number; height: number; ratio: number }> =
      [];

    for (let i = 0; i < mediaItems.length; i++) {
      const item = mediaItems[i];
      if (item.type === 'IMAGE') {
        const dim = await this.getImageDimensions(item.url);
        const ratio = dim.width / dim.height;

        // Validate individual image aspect ratio
        this.validateAspectRatio(dim.width, dim.height, i);

        dimensions.push({ ...dim, ratio });
        this.logger.log(
          `Image ${i + 1}: ${dim.width}x${dim.height} (ratio: ${ratio.toFixed(2)})`,
        );
      }
    }

    // Mixed ratios are NOT refused. Meta crops them itself: "Carousel images
    // are all cropped based on the first image in the carousel, with the
    // default being a 1:1 aspect ratio" (Content Publishing guide,
    // Limitations). Refusing here failed carousels Instagram would have
    // published. Logged so a crop someone did not expect can be traced.
    if (dimensions.length > 1) {
      const firstRatio = dimensions[0].ratio;
      for (let i = 1; i < dimensions.length; i++) {
        if (Math.abs(dimensions[i].ratio - firstRatio) > 0.1) {
          this.logger.log(
            `Carousel image ${i + 1} (ratio ${dimensions[i].ratio.toFixed(2)}) differs from image 1 (${firstRatio.toFixed(2)}); Instagram crops it to image 1's ratio`,
          );
        }
      }
    }

    this.logger.log('All carousel images passed aspect ratio validation');
  }

  /**
   * Get Instagram account info using Instagram User Access Token
   * This works with tokens generated from Meta Developer Dashboard
   */
  async getAccountInfoWithUserToken(
    accessToken: string,
  ): Promise<InstagramUser> {
    // First get the user ID using /me endpoint
    const meUrl = new URL(`${this.instagramApiUrl}/me`);
    meUrl.searchParams.set('access_token', accessToken);
    meUrl.searchParams.set(
      'fields',
      // `user_id` is the IG professional account ID that webhooks send as
      // `entry.id`; `id` is the app-scoped ID Graph calls use. We need both.
      'id,user_id,username,name,profile_picture_url,followers_count,follows_count,media_count,biography,website,account_type',
    );

    this.logger.log(
      `Fetching Instagram user info from: ${meUrl.toString().replace(accessToken, 'TOKEN_HIDDEN')}`,
    );

    const response = await fetch(meUrl.toString());

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to fetch Instagram account info:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch Instagram account info',
      );
    }

    const data = await response.json();
    this.logger.log(`Instagram user data: ${JSON.stringify(data)}`);

    return {
      id: data.id,
      // `user_id` may be absent on very old Graph versions; fall back to `id`
      // only as a last resort (it will simply not match a webhook then).
      userId: data.user_id ? String(data.user_id) : undefined,
      username: data.username || 'unknown',
      name: data.name || data.username || 'Instagram User',
      profilePictureUrl: data.profile_picture_url || null,
      followersCount: data.followers_count || 0,
      followsCount: data.follows_count || 0,
      mediaCount: data.media_count || 0,
      biography: data.biography || null,
      website: data.website || null,
    };
  }

  /**
   * Get Instagram Business/Creator account info
   * Note: Requires page access token from the connected Facebook Page
   */
  async getAccountInfo(
    instagramAccountId: string,
    pageAccessToken: string,
  ): Promise<InstagramUser> {
    const url = new URL(`${this.graphApiUrl}/${instagramAccountId}`);
    url.searchParams.set('access_token', pageAccessToken);
    url.searchParams.set(
      'fields',
      'id,username,name,profile_picture_url,followers_count,follows_count,media_count,biography,website',
    );

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to fetch Instagram account info:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch Instagram account info',
      );
    }

    const data = await response.json();

    return {
      id: data.id,
      username: data.username,
      name: data.name || data.username,
      profilePictureUrl: data.profile_picture_url || null,
      followersCount: data.followers_count || 0,
      followsCount: data.follows_count || 0,
      mediaCount: data.media_count || 0,
      biography: data.biography || null,
      website: data.website || null,
    };
  }

  /**
   * Get user's Instagram media/posts
   */
  async getUserMedia(
    instagramAccountId: string,
    pageAccessToken: string,
    limit: number = 25,
    after?: string,
  ): Promise<{ media: InstagramMedia[]; nextCursor: string | null }> {
    const url = new URL(`${this.graphApiUrl}/${instagramAccountId}/media`);
    url.searchParams.set('access_token', pageAccessToken);
    url.searchParams.set(
      'fields',
      'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count',
    );
    url.searchParams.set('limit', limit.toString());

    if (after) {
      url.searchParams.set('after', after);
    }

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to fetch Instagram media:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch Instagram media',
      );
    }

    const data = await response.json();

    return {
      media: (data.data || []).map((item: any) => ({
        id: item.id,
        caption: item.caption || null,
        mediaType: item.media_type,
        mediaUrl: item.media_url || null,
        thumbnailUrl: item.thumbnail_url || null,
        permalink: item.permalink,
        timestamp: item.timestamp,
        likeCount: item.like_count || 0,
        commentsCount: item.comments_count || 0,
      })),
      nextCursor: data.paging?.cursors?.after || null,
    };
  }

  /**
   * Create an image post on Instagram
   */
  async createImagePost(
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
    return await this.publishContainer(
      instagramAccountId,
      pageAccessToken,
      creationId,
    );
  }

  /**
   * Create a video/reel post on Instagram
   */
  async createVideoPost(
    instagramAccountId: string,
    pageAccessToken: string,
    videoUrl: string,
    caption?: string,
    isReel: boolean = false,
  ): Promise<{ postId: string }> {
    // Step 1: Create media container for video
    const containerUrl = new URL(
      `${this.graphApiUrl}/${instagramAccountId}/media`,
    );

    // Always REELS: Meta stopped accepting `media_type=VIDEO` on
    // 2023-11-09 ("Use the REELS media type to publish a video to your
    // feed"). A feed video is a reel shared to the feed.
    const containerBody: Record<string, string> = {
      access_token: pageAccessToken,
      video_url: videoUrl,
      media_type: 'REELS',
      ...(isReel ? {} : { share_to_feed: 'true' }),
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
      this.logger.error('Failed to create Instagram video container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create Instagram video post',
      );
    }

    const containerData = await containerResponse.json();
    const creationId = containerData.id;

    // Wait for video to be processed (poll status)
    await this.waitForMediaReady(creationId, pageAccessToken);

    // Step 2: Publish the container
    return await this.publishContainer(
      instagramAccountId,
      pageAccessToken,
      creationId,
    );
  }

  /**
   * Create a carousel post on Instagram (multiple images/videos)
   */
  async createCarouselPost(
    instagramAccountId: string,
    pageAccessToken: string,
    mediaItems: Array<{ type: 'IMAGE' | 'VIDEO'; url: string }>,
    caption?: string,
  ): Promise<{ postId: string }> {
    if (
      mediaItems.length < 2 ||
      mediaItems.length > INSTAGRAM_CAROUSEL_MAX_ITEMS
    ) {
      throw new BadRequestException(
        `Carousel posts require between 2 and ${INSTAGRAM_CAROUSEL_MAX_ITEMS} media items`,
      );
    }

    // Validate aspect ratios before sending to Instagram
    await this.validateCarouselAspectRatios(mediaItems);

    // Step 1: Create containers for each media item
    const childContainerIds: string[] = [];

    for (const item of mediaItems) {
      const containerUrl = new URL(
        `${this.graphApiUrl}/${instagramAccountId}/media`,
      );

      const containerBody: Record<string, string> = {
        access_token: pageAccessToken,
        is_carousel_item: 'true',
      };

      if (item.type === 'IMAGE') {
        containerBody.image_url = item.url;
      } else {
        containerBody.video_url = item.url;
        containerBody.media_type = 'VIDEO';
      }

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

      // Wait for video items to be ready
      if (item.type === 'VIDEO') {
        await this.waitForMediaReady(containerData.id, pageAccessToken);
      }
    }

    // Step 2: Create carousel container
    const carouselUrl = new URL(
      `${this.graphApiUrl}/${instagramAccountId}/media`,
    );

    const carouselBody: Record<string, string> = {
      access_token: pageAccessToken,
      media_type: 'CAROUSEL',
      children: childContainerIds.join(','),
    };

    if (caption) {
      carouselBody.caption = caption;
    }

    const carouselResponse = await fetch(carouselUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(carouselBody),
    });

    if (!carouselResponse.ok) {
      const error = await carouselResponse.json();
      this.logger.error('Failed to create carousel container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create carousel post',
      );
    }

    const carouselData = await carouselResponse.json();

    // Step 3: Publish the carousel
    return await this.publishContainer(
      instagramAccountId,
      pageAccessToken,
      carouselData.id,
    );
  }

  /**
   * Create a story post on Instagram (image or video)
   * Stories expire after 24 hours and do not support captions
   */
  async createStoryPost(
    instagramAccountId: string,
    pageAccessToken: string,
    mediaUrl: string,
    mediaType: 'IMAGE' | 'VIDEO',
  ): Promise<{ postId: string }> {
    this.logger.log(
      `Creating Instagram story for account ${instagramAccountId}`,
    );

    // Step 1: Create media container with media_type=STORIES
    const containerUrl = new URL(
      `${this.graphApiUrl}/${instagramAccountId}/media`,
    );

    const containerBody: Record<string, string> = {
      access_token: pageAccessToken,
      media_type: 'STORIES',
    };

    if (mediaType === 'IMAGE') {
      containerBody.image_url = mediaUrl;
    } else {
      containerBody.video_url = mediaUrl;
    }

    const containerResponse = await fetch(containerUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(containerBody),
    });

    if (!containerResponse.ok) {
      const error = await containerResponse.json();
      this.logger.error('Failed to create Instagram story container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create Instagram story',
      );
    }

    const containerData = await containerResponse.json();
    const creationId = containerData.id;

    // Step 2: Wait for media to be processed
    await this.waitForMediaReady(creationId, pageAccessToken);

    // Step 3: Publish the container
    return await this.publishContainer(
      instagramAccountId,
      pageAccessToken,
      creationId,
    );
  }

  /**
   * Wait for media container to be ready (for video uploads)
   */
  private async waitForMediaReady(
    containerId: string,
    accessToken: string,
    maxAttempts: number = 30,
  ): Promise<void> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const url = new URL(`${this.graphApiUrl}/${containerId}`);
      url.searchParams.set('access_token', accessToken);
      url.searchParams.set('fields', 'status_code');

      const response = await fetch(url.toString());
      const data = await response.json();

      if (data.status_code === 'FINISHED') {
        return;
      }

      if (data.status_code === 'ERROR') {
        throw new BadRequestException('Media processing failed');
      }

      // Wait 2 seconds before next poll
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    throw new BadRequestException('Media processing timed out');
  }

  /**
   * Publish a media container
   */
  private async publishContainer(
    instagramAccountId: string,
    pageAccessToken: string,
    creationId: string,
  ): Promise<{ postId: string }> {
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
   * Get account insights (requires Instagram Business account)
   */
  async getAccountInsights(
    instagramAccountId: string,
    pageAccessToken: string,
    period: 'day' | 'week' | 'days_28' = 'day',
  ): Promise<InstagramInsights> {
    const url = new URL(`${this.graphApiUrl}/${instagramAccountId}/insights`);
    url.searchParams.set('access_token', pageAccessToken);
    url.searchParams.set(
      'metric',
      'impressions,reach,profile_views,website_clicks',
    );
    url.searchParams.set('period', period);

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to fetch Instagram insights:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to fetch Instagram insights',
      );
    }

    const data = await response.json();
    const insights: InstagramInsights = {
      impressions: 0,
      reach: 0,
      profileViews: 0,
      websiteClicks: 0,
    };

    for (const metric of data.data || []) {
      const value = metric.values?.[0]?.value || 0;
      switch (metric.name) {
        case 'impressions':
          insights.impressions = value;
          break;
        case 'reach':
          insights.reach = value;
          break;
        case 'profile_views':
          insights.profileViews = value;
          break;
        case 'website_clicks':
          insights.websiteClicks = value;
          break;
      }
    }

    return insights;
  }

  /**
   * Delete a post
   */
  async deletePost(mediaId: string, pageAccessToken: string): Promise<boolean> {
    const url = new URL(`${this.graphApiUrl}/${mediaId}`);
    url.searchParams.set('access_token', pageAccessToken);

    const response = await fetch(url.toString(), {
      method: 'DELETE',
    });

    if (!response.ok) {
      const error = await response.json();
      this.logger.error('Failed to delete Instagram post:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to delete Instagram post',
      );
    }

    const data = await response.json();
    return data.success === true;
  }

  // ==========================================================================
  // Instagram Business Login Content Publishing
  // These methods use graph.instagram.com (not graph.facebook.com)
  // ==========================================================================

  /**
   * Create an image post using Instagram Business Login token
   * Uses graph.instagram.com API
   */
  async createImagePostWithUserToken(
    userId: string,
    accessToken: string,
    imageUrl: string,
    caption?: string,
    settings?: InstagramFeedSettings,
  ): Promise<{ postId: string }> {
    this.logger.log(`Creating Instagram image post for user ${userId}`);

    // Step 1: Create media container
    // Instagram API expects form-urlencoded data, not JSON
    const containerUrl = new URL(`${this.instagramApiUrl}/${userId}/media`);

    const containerParams = new URLSearchParams();
    containerParams.set('access_token', accessToken);
    containerParams.set('image_url', imageUrl);

    if (caption) {
      containerParams.set('caption', caption);
    }

    // An image's tags must carry coordinates; Meta rejects one without.
    applySettings(containerParams, settings, { requireCoordinates: true });
    const altText = settings?.altText?.trim();
    if (altText) containerParams.set('alt_text', altText);

    this.logger.log(`Creating media container at: ${containerUrl.toString()}`);

    const containerResponse = await fetch(containerUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: containerParams,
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
    this.logger.log(
      `Media container created: ${creationId}, waiting for processing...`,
    );

    // Step 2: Wait for the container to be ready (even images need processing time)
    await this.waitForMediaReadyWithUserToken(creationId, accessToken);

    // Step 3: Publish the container
    return await this.publishContainerWithUserToken(
      userId,
      accessToken,
      creationId,
    );
  }

  /**
   * Create a video/reel post using Instagram Business Login token
   * Uses graph.instagram.com API
   *
   * `mediaType` says what the caller is making:
   *   - 'VIDEO' (default for legacy callers) → a feed video
   *   - 'REELS'                              → a Reel
   * The boolean `isReel` form is kept for backwards compatibility but
   * `mediaType` takes precedence when both are passed.
   *
   * Either way the container is sent as `media_type=REELS`: Meta stopped
   * accepting `VIDEO` on 2023-11-09 and says to "use the REELS media type to
   * publish a video to your feed" (Graph API changelog, June 28, 2022
   * out-of-cycle changes). A feed video is therefore a reel with
   * `share_to_feed=true`, so it still appears in the feed; the Reel-only
   * settings (cover, cover frame, audio name, the person's own Show in feed)
   * are not sent for it, because a feed Post never offered them.
   *
   * Shipped but untested with a live account — verify in smoke test.
   */
  async createVideoPostWithUserToken(
    userId: string,
    accessToken: string,
    videoUrl: string,
    caption?: string,
    isReel: boolean = false,
    mediaType?: 'VIDEO' | 'REELS',
    settings?: InstagramReelSettings,
  ): Promise<{ postId: string }> {
    const isFeedVideo = (mediaType ?? (isReel ? 'REELS' : 'VIDEO')) === 'VIDEO';
    this.logger.log(
      `Creating Instagram ${isFeedVideo ? 'feed video (reel shared to feed)' : 'reel'} post for user ${userId}`,
    );

    // Step 1: Create media container for video
    const containerUrl = new URL(`${this.instagramApiUrl}/${userId}/media`);

    const containerParams = new URLSearchParams();
    containerParams.set('access_token', accessToken);
    containerParams.set('video_url', videoUrl);
    containerParams.set('media_type', 'REELS');

    if (caption) {
      containerParams.set('caption', caption);
    }

    // What the caller asked for decides which settings go: a feed video
    // carries the feed settings only, and is always shared to the feed —
    // that is what makes it a feed post rather than a Reels-tab-only reel.
    applySettings(containerParams, settings, {
      requireCoordinates: false,
      isReel: !isFeedVideo,
    });
    if (isFeedVideo) containerParams.set('share_to_feed', 'true');

    const containerResponse = await fetch(containerUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: containerParams,
    });

    if (!containerResponse.ok) {
      const error = await containerResponse.json();
      this.logger.error('Failed to create Instagram video container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create Instagram video post',
      );
    }

    const containerData = await containerResponse.json();
    const creationId = containerData.id;
    this.logger.log(
      `Video container created: ${creationId}, waiting for processing...`,
    );

    // Wait for video to be processed
    await this.waitForMediaReadyWithUserToken(creationId, accessToken);

    // Step 2: Publish the container
    return await this.publishContainerWithUserToken(
      userId,
      accessToken,
      creationId,
    );
  }

  /**
   * Create a carousel post using Instagram Business Login token
   * Uses graph.instagram.com API
   */
  async createCarouselPostWithUserToken(
    userId: string,
    accessToken: string,
    mediaItems: Array<{
      type: 'IMAGE' | 'VIDEO';
      url: string;
      /** Tags for THIS slide — see the asymmetry note below. */
      userTags?: InstagramUserTag[];
      /** This slide's alt text; images only (see InstagramFeedSettings). */
      altText?: string;
    }>,
    caption?: string,
    settings?: InstagramFeedSettings,
  ): Promise<{ postId: string }> {
    if (
      mediaItems.length < 2 ||
      mediaItems.length > INSTAGRAM_CAROUSEL_MAX_ITEMS
    ) {
      throw new BadRequestException(
        `Carousel posts require between 2 and ${INSTAGRAM_CAROUSEL_MAX_ITEMS} media items`,
      );
    }

    // Validate aspect ratios before sending to Instagram
    await this.validateCarouselAspectRatios(mediaItems);

    this.logger.log(
      `Creating Instagram carousel with ${mediaItems.length} items for user ${userId}`,
    );

    // Step 1: Create containers for each media item
    const childContainerIds: string[] = [];

    for (const item of mediaItems) {
      const containerUrl = new URL(`${this.instagramApiUrl}/${userId}/media`);

      const containerParams = new URLSearchParams();
      containerParams.set('access_token', accessToken);
      containerParams.set('is_carousel_item', 'true');

      if (item.type === 'IMAGE') {
        containerParams.set('image_url', item.url);
        const altText = item.altText?.trim();
        if (altText) containerParams.set('alt_text', altText);
      } else {
        containerParams.set('video_url', item.url);
        containerParams.set('media_type', 'VIDEO');
      }

      // A carousel is asymmetric. `user_tags` belongs to the ITEM — each
      // slide tags the people in that picture — while the caption,
      // collaborators, location and the AI disclosure describe the post and
      // go on the parent below. Putting the post-level ones here would
      // repeat one post's settings on every slide, and Meta rejects
      // `is_ai_generated` on a child outright.
      applyUserTags(containerParams, item.userTags, item.type === 'IMAGE');

      const containerResponse = await fetch(containerUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: containerParams,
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

      // Wait for all items to be ready (images and videos)
      await this.waitForMediaReadyWithUserToken(containerData.id, accessToken);
    }

    // Step 2: Create carousel container
    const carouselUrl = new URL(`${this.instagramApiUrl}/${userId}/media`);

    const carouselParams = new URLSearchParams();
    carouselParams.set('access_token', accessToken);
    carouselParams.set('media_type', 'CAROUSEL');
    carouselParams.set('children', childContainerIds.join(','));

    if (caption) {
      carouselParams.set('caption', caption);
    }

    // The post-level half of the split. `userTags` is deliberately not
    // passed: Meta's carousel parameter list has no `user_tags`.
    applySettings(
      carouselParams,
      { ...settings, userTags: undefined },
      { requireCoordinates: false },
    );

    const carouselResponse = await fetch(carouselUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: carouselParams,
    });

    if (!carouselResponse.ok) {
      const error = await carouselResponse.json();
      this.logger.error('Failed to create carousel container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create carousel post',
      );
    }

    const carouselData = await carouselResponse.json();
    this.logger.log(`Carousel container created: ${carouselData.id}`);

    // Step 3: Wait for the carousel container itself to be FINISHED.
    // Child media being FINISHED is necessary but not sufficient — the carousel
    // container also goes through its own assembly phase before /media_publish
    // accepts it. Skipping this step trips IG error 2207027 ("Media not ready").
    await this.waitForMediaReadyWithUserToken(carouselData.id, accessToken);

    // Step 4: Publish the carousel
    return await this.publishContainerWithUserToken(
      userId,
      accessToken,
      carouselData.id,
    );
  }

  /**
   * Create a story post using Instagram Business Login token
   * Uses graph.instagram.com API
   * Stories expire after 24 hours and do not support captions
   */
  async createStoryPostWithUserToken(
    userId: string,
    accessToken: string,
    mediaUrl: string,
    mediaType: 'IMAGE' | 'VIDEO',
    userTags?: InstagramUserTag[],
  ): Promise<{ postId: string }> {
    this.logger.log(`Creating Instagram story for user ${userId}`);

    // Step 1: Create media container with media_type=STORIES
    const containerUrl = new URL(`${this.instagramApiUrl}/${userId}/media`);

    const containerParams = new URLSearchParams();
    containerParams.set('access_token', accessToken);
    containerParams.set('media_type', 'STORIES');

    if (mediaType === 'IMAGE') {
      containerParams.set('image_url', mediaUrl);
    } else {
      containerParams.set('video_url', mediaUrl);
    }

    // A story mention IS `user_tags` — Meta added support for image and
    // video stories in July 2025. It is not the sticker API, which is
    // what the composer's separate "Stickers" row would need and which
    // Meta does not expose at all. Coordinates are optional here, unlike
    // on a feed image.
    applyUserTags(containerParams, userTags, false);

    const containerResponse = await fetch(containerUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: containerParams,
    });

    if (!containerResponse.ok) {
      const error = await containerResponse.json();
      this.logger.error('Failed to create Instagram story container:', error);
      throw new BadRequestException(
        error.error?.message || 'Failed to create Instagram story',
      );
    }

    const containerData = await containerResponse.json();
    const creationId = containerData.id;
    this.logger.log(
      `Story container created: ${creationId}, waiting for processing...`,
    );

    // Step 2: Wait for media to be processed
    await this.waitForMediaReadyWithUserToken(creationId, accessToken);

    // Step 3: Publish the container
    return await this.publishContainerWithUserToken(
      userId,
      accessToken,
      creationId,
    );
  }

  /**
   * Convenience wrapper for the composer: post a Story given a boolean flag
   * for whether the media is a video. Delegates to createStoryPostWithUserToken.
   *
   * Shipped but untested with a live account — verify in smoke test.
   */
  async createStoryWithUserToken(
    userId: string,
    accessToken: string,
    mediaUrl: string,
    isVideo: boolean,
    userTags?: InstagramUserTag[],
  ): Promise<{ postId: string }> {
    return this.createStoryPostWithUserToken(
      userId,
      accessToken,
      mediaUrl,
      isVideo ? 'VIDEO' : 'IMAGE',
      userTags,
    );
  }

  /**
   * Wait for media to be ready (for video uploads) - Instagram Business Login version
   */
  private async waitForMediaReadyWithUserToken(
    containerId: string,
    accessToken: string,
    maxAttempts: number = 30,
  ): Promise<void> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const url = new URL(`${this.instagramApiUrl}/${containerId}`);
      url.searchParams.set('access_token', accessToken);
      url.searchParams.set('fields', 'status_code');

      const response = await fetch(url.toString());
      const data = await response.json();

      this.logger.log(
        `Media status check ${attempt + 1}/${maxAttempts}: ${data.status_code}`,
      );

      if (data.status_code === 'FINISHED') {
        return;
      }

      if (data.status_code === 'ERROR') {
        throw new BadRequestException('Media processing failed');
      }

      // Wait 2 seconds before next poll
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    throw new BadRequestException('Media processing timed out');
  }

  /**
   * Publish a media container - Instagram Business Login version.
   *
   * IG occasionally returns error_subcode 2207027 ("Media not ready") for a
   * brief window after the container reports FINISHED. We retry up to 3 times
   * with exponential backoff for that specific case so a transient race
   * doesn't fail the publish.
   */
  private async publishContainerWithUserToken(
    userId: string,
    accessToken: string,
    creationId: string,
  ): Promise<{ postId: string }> {
    const publishUrl = new URL(
      `${this.instagramApiUrl}/${userId}/media_publish`,
    );

    this.logger.log(`Publishing media container ${creationId}`);

    const publishParams = new URLSearchParams();
    publishParams.set('access_token', accessToken);
    publishParams.set('creation_id', creationId);

    const MAX_ATTEMPTS = 3;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const publishResponse = await fetch(publishUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: publishParams,
      });

      if (publishResponse.ok) {
        const publishData = await publishResponse.json();
        this.logger.log(
          `Instagram post published successfully: ${publishData.id}`,
        );
        return { postId: publishData.id };
      }

      const error = (await publishResponse.json().catch(() => ({}))) as {
        error?: { message?: string; error_subcode?: number; code?: number };
      };
      lastError = error;

      const subcode = error.error?.error_subcode;
      const isNotReady = subcode === 2207027;

      if (!isNotReady || attempt === MAX_ATTEMPTS) {
        this.logger.error('Failed to publish Instagram post:', error);
        throw new BadRequestException(
          error.error?.message || 'Failed to publish Instagram post',
        );
      }

      // Backoff: 3s, 6s, 12s
      const backoffMs = 3000 * Math.pow(2, attempt - 1);
      this.logger.warn(
        `IG reported "Media not ready" (subcode 2207027) on attempt ${attempt}/${MAX_ATTEMPTS} — retrying in ${backoffMs}ms`,
      );
      await new Promise((r) => setTimeout(r, backoffMs));
    }

    // Should be unreachable — the loop either returns or throws above.
    throw new BadRequestException(
      (lastError as { error?: { message?: string } })?.error?.message ||
        'Failed to publish Instagram post after retries',
    );
  }

  // ==========================================================================
  // Instagram Business Login Token Management
  // ==========================================================================

  /**
   * Exchange short-lived token for long-lived token (60 days)
   * Instagram Business Login returns short-lived tokens (1 hour)
   * This method exchanges them for long-lived tokens
   */
  async exchangeForLongLivedToken(shortLivedToken: string): Promise<{
    accessToken: string;
    expiresIn: number;
  }> {
    const clientSecret = process.env.INSTAGRAM_CLIENT_SECRET;
    if (!clientSecret) {
      throw new BadRequestException('INSTAGRAM_CLIENT_SECRET not configured');
    }

    const url = new URL('https://graph.instagram.com/access_token');
    url.searchParams.set('grant_type', 'ig_exchange_token');
    url.searchParams.set('client_secret', clientSecret);
    url.searchParams.set('access_token', shortLivedToken);

    this.logger.log(
      'Exchanging Instagram short-lived token for long-lived token',
    );

    const response = await fetch(url.toString());
    if (!response.ok) {
      const error = await response.text();
      this.logger.error(`Failed to exchange Instagram token: ${error}`);
      throw new BadRequestException(`Failed to exchange token: ${error}`);
    }

    const data = await response.json();
    this.logger.log(
      `Instagram long-lived token obtained, expires in ${data.expires_in} seconds`,
    );

    return {
      accessToken: data.access_token,
      expiresIn: data.expires_in, // ~5184000 seconds (60 days)
    };
  }

  /**
   * Posts a comment on a published Instagram media.
   * Uses Instagram Graph API: POST /{ig-media-id}/comments
   *
   * Only works for Business and Creator accounts (User Token flow).
   *
   * @returns the new comment's ID
   */
  async postCommentWithUserToken(
    igUserAccessToken: string,
    mediaId: string,
    message: string,
  ): Promise<{ commentId: string }> {
    if (!message || !message.trim()) {
      throw new Error('Comment message is required');
    }

    // Match the file's *WithUserToken pattern: graph.instagram.com base URL
    // with form-urlencoded body for POST.
    const url = new URL(`${this.instagramApiUrl}/${mediaId}/comments`);

    const params = new URLSearchParams();
    params.set('access_token', igUserAccessToken);
    params.set('message', message);

    this.logger.log(`Posting Instagram comment on media ${mediaId}`);

    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });

    if (!response.ok) {
      const error = (await response.json().catch(() => ({}))) as {
        error?: { message?: string; code?: number };
      };
      const reason = error?.error?.message ?? `HTTP ${response.status}`;
      this.logger.error(`Failed to post Instagram comment: ${reason}`);
      throw new Error(`Instagram comment post failed: ${reason}`);
    }

    const data = (await response.json()) as { id?: string };
    if (!data.id) {
      throw new Error('Instagram returned no comment ID');
    }

    this.logger.log(`Instagram comment posted: ${data.id}`);
    return { commentId: data.id };
  }

  /**
   * Refresh a long-lived token (extends by another 60 days)
   * Can only refresh tokens that are at least 24 hours old but not expired
   */
  async refreshLongLivedToken(longLivedToken: string): Promise<{
    accessToken: string;
    expiresIn: number;
  }> {
    const url = new URL('https://graph.instagram.com/refresh_access_token');
    url.searchParams.set('grant_type', 'ig_refresh_token');
    url.searchParams.set('access_token', longLivedToken);

    this.logger.log('Refreshing Instagram long-lived token');

    const response = await fetch(url.toString());
    if (!response.ok) {
      const error = await response.text();
      this.logger.error(`Failed to refresh Instagram token: ${error}`);
      throw new BadRequestException(`Failed to refresh token: ${error}`);
    }

    const data = await response.json();
    this.logger.log(
      `Instagram token refreshed, expires in ${data.expires_in} seconds`,
    );

    return {
      accessToken: data.access_token,
      expiresIn: data.expires_in,
    };
  }

  // ==========================================================================
  // Inbox — fetch comments on a media item / reply to a comment
  // ==========================================================================

  /**
   * Fetch comments on a Business/Creator IG media post (including nested replies).
   * Uses graph.instagram.com so it works with the IG-direct token returned by
   * Instagram Business Login.
   *
   * Required scope: instagram_business_manage_comments.
   */
  async fetchMediaComments(
    igUserAccessToken: string,
    mediaId: string,
    since?: Date,
  ): Promise<InstagramComment[]> {
    // ONE-TIME diagnostic per process — verify the actual scopes granted to
    // this IG Business Login token. "Ready for testing" in the Meta App
    // console only means the scope is configurable; if it was added AFTER
    // the channel was connected, the existing token won't carry it.
    //
    // Note: IG Business Login tokens (issued by graph.instagram.com) cannot
    // be introspected via graph.facebook.com/debug_token — that's for FB
    // access tokens only. Use the IG /me/permissions endpoint instead.
    if (!InstagramService.debugTokenLoggedOnce) {
      InstagramService.debugTokenLoggedOnce = true;
      try {
        const dbg = await fetch(
          `${this.instagramApiUrl}/me/permissions?access_token=${encodeURIComponent(
            igUserAccessToken,
          )}`,
        );
        const dbgBody = await dbg.text();
        this.logger.log(
          `IG /me/permissions (first call this process): ${dbgBody.slice(0, 1000)}`,
        );
        // Also log basic /me to confirm the token can hit ANY IG endpoint —
        // helps tell "scope missing" from "token invalid".
        const me = await fetch(
          `${this.instagramApiUrl}/me?fields=id,username,account_type&access_token=${encodeURIComponent(
            igUserAccessToken,
          )}`,
        );
        const meBody = await me.text();
        this.logger.log(`IG /me (account_type check): ${meBody.slice(0, 500)}`);
      } catch (err) {
        this.logger.warn(
          `IG token diagnostic failed: ${(err as Error).message}`,
        );
      }
    }

    const out: InstagramComment[] = [];
    let nextUrl: string | null = this.buildIgCommentsUrl(
      mediaId,
      igUserAccessToken,
    );

    for (let i = 0; i < 5 && nextUrl; i++) {
      const res = await fetch(nextUrl);
      if (!res.ok) {
        const errText = await res.text();
        // Same graceful handling as the FB poller — Stories / Reels / deleted
        // media may not expose a /comments edge. Catch (#100) / "nonexisting
        // field" errors here so a single bad media doesn't crash the poll.
        // Thrown, not swallowed: "no comments" and "no comments edge" look
        // identical to the caller, and only one of them is worth asking about
        // again. One Story was polled 20,169 times in seven days because this
        // returned an empty array. The inbox adapter records it and stops.
        const nonCommentable = nonCommentableReason(res.status, errText);
        if (nonCommentable) {
          throw new NonCommentableMediaError(mediaId, nonCommentable);
        }
        this.logger.error(`Instagram fetchMediaComments failed: ${errText}`);
        throw new Error(`Instagram fetchMediaComments failed: ${res.status}`);
      }

      // Diagnostic: log raw response body when the result is empty. In Meta
      // App development mode the API returns 200 OK with `data: []` for
      // comments made by accounts that aren't app testers/admins — there's
      // no error, no warning, just no data. Without this log it's impossible
      // to tell "post genuinely has no comments" from "dev-mode filter ate
      // them". Remove after the app passes Meta App Review.
      const cloned = res.clone();
      const rawBody = await cloned.text();
      try {
        const parsedForLog = JSON.parse(rawBody) as { data?: unknown[] };
        const dataLen = Array.isArray(parsedForLog.data)
          ? parsedForLog.data.length
          : 0;
        if (dataLen === 0) {
          this.logger.debug(
            `Instagram fetchMediaComments: media ${mediaId} raw response (data empty): ${rawBody.slice(0, 500)}`,
          );
        }
      } catch {
        // ignore JSON parse failure here — main path will still handle
      }
      const data = (await res.json()) as {
        data?: InstagramCommentRaw[];
        paging?: { next?: string };
      };

      for (const raw of data.data ?? []) {
        const createdAt = new Date(raw.timestamp);
        if (since && createdAt <= since) continue;

        out.push({
          id: raw.id,
          parentId: null,
          message: raw.text ?? '',
          createdAt,
          likeCount: raw.like_count ?? 0,
          author: {
            id: raw.from?.id ?? raw.username ?? '',
            name: raw.username ?? raw.from?.username ?? '',
          },
        });

        if (raw.replies?.data) {
          for (const reply of raw.replies.data) {
            const replyCreatedAt = new Date(reply.timestamp);
            if (since && replyCreatedAt <= since) continue;
            out.push({
              id: reply.id,
              parentId: raw.id,
              message: reply.text ?? '',
              createdAt: replyCreatedAt,
              likeCount: reply.like_count ?? 0,
              author: {
                id: reply.from?.id ?? reply.username ?? '',
                name: reply.username ?? reply.from?.username ?? '',
              },
            });
          }
        }
      }
      nextUrl = data.paging?.next ?? null;
    }
    return out;
  }

  private buildIgCommentsUrl(
    mediaId: string,
    igUserAccessToken: string,
  ): string {
    const url = new URL(`${this.instagramApiUrl}/${mediaId}/comments`);
    url.searchParams.set('access_token', igUserAccessToken);
    url.searchParams.set(
      'fields',
      [
        'id',
        'text',
        'timestamp',
        'username',
        'like_count',
        'from{id,username}',
        // Inline nested replies (IG depth limit is 2 — same as FB).
        'replies.limit(50){id,text,timestamp,username,like_count,from{id,username}}',
      ].join(','),
    );
    url.searchParams.set('limit', '100');
    return url.toString();
  }

  /**
   * Activate webhook delivery for this IG Business account.
   *
   * App-level webhook config in Meta Dashboard isn't enough — each IG account
   * must POST to its `/subscribed_apps` to opt in. Without this, Meta won't
   * deliver `comments` events for the account.
   *
   * Idempotent — safe to call repeatedly.
   */
  async subscribeAccountToWebhooks(
    igUserId: string,
    igUserAccessToken: string,
    fields: string[] = ['comments'],
  ): Promise<{ success: boolean }> {
    const url = new URL(`${this.instagramApiUrl}/${igUserId}/subscribed_apps`);
    url.searchParams.set('access_token', igUserAccessToken);
    url.searchParams.set('subscribed_fields', fields.join(','));

    const res = await fetch(url.toString(), { method: 'POST' });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(
        `IG subscribeAccountToWebhooks failed for ${igUserId}: ${err}`,
      );
      throw new Error(`IG webhook subscription failed: ${res.status} ${err}`);
    }
    const data = (await res.json()) as { success?: boolean };
    this.logger.log(
      `IG account ${igUserId} subscribed to webhook fields [${fields.join(',')}]`,
    );
    return { success: data.success ?? true };
  }

  /**
   * Diagnostic — what's Meta's view of this IG account's webhook subscription?
   * Returns the raw response from GET /{ig-user-id}/subscribed_apps which
   * lists apps + their subscribed fields. Empty `data: []` = NOT subscribed.
   * Phase 2.3 troubleshooting helper.
   */
  async getWebhookSubscriptionStatus(
    igUserId: string,
    igUserAccessToken: string,
  ): Promise<{
    subscribed: boolean;
    fields: string[];
    raw: unknown;
  }> {
    const url = new URL(`${this.instagramApiUrl}/${igUserId}/subscribed_apps`);
    url.searchParams.set('access_token', igUserAccessToken);
    const res = await fetch(url.toString());
    const raw = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { subscribed: false, fields: [], raw };
    }
    const apps = (raw as { data?: Array<{ subscribed_fields?: string[] }> })
      .data;
    if (!apps || apps.length === 0) {
      return { subscribed: false, fields: [], raw };
    }
    return {
      subscribed: true,
      fields: apps[0].subscribed_fields ?? [],
      raw,
    };
  }

  /**
   * Reply to an existing IG comment (nested under it).
   * Uses POST /{comment-id}/replies — same auth as posting top-level comments.
   */
  async replyToCommentWithUserToken(
    igUserAccessToken: string,
    parentCommentId: string,
    message: string,
  ): Promise<{ commentId: string }> {
    const url = new URL(`${this.instagramApiUrl}/${parentCommentId}/replies`);
    const params = new URLSearchParams();
    params.set('access_token', igUserAccessToken);
    params.set('message', message);

    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });

    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`Instagram replyToComment failed: ${err}`);
      throw new Error(`Instagram replyToComment failed: ${res.status} ${err}`);
    }

    const data = (await res.json()) as { id?: string };
    if (!data.id) throw new Error('Instagram returned no reply id');
    return { commentId: data.id };
  }

  // ==========================================================================
  // Instagram Direct DM — Phase 2.1.ig-impl
  // ==========================================================================
  // Uses the IG Business Login API host (graph.instagram.com) since that's
  // the auth flow the user wired in the Meta dashboard. Endpoints mirror the
  // FB Messenger unified Messaging API.

  /**
   * Resolve an IG sender (IGSID) to their public profile. Webhook payloads
   * only include the IGSID — name + avatar fetched via this call.
   */
  async getInstagramUserProfile(
    igsid: string,
    accessToken: string,
  ): Promise<{
    name: string | null;
    username: string | null;
    profilePictureUrl: string | null;
  } | null> {
    try {
      const url = new URL(`${this.instagramApiUrl}/${igsid}`);
      url.searchParams.set('fields', 'name,username,profile_pic');
      url.searchParams.set('access_token', accessToken);

      const res = await fetch(url.toString());
      if (!res.ok) {
        const err = await res.text();
        this.logger.warn(
          `IG getUserProfile failed for igsid=${igsid}: ${res.status} ${err}`,
        );
        return null;
      }
      const data = (await res.json()) as {
        name?: string;
        username?: string;
        profile_pic?: string;
      };
      return {
        name: data.name ?? null,
        username: data.username ?? null,
        profilePictureUrl: data.profile_pic ?? null,
      };
    } catch (err) {
      this.logger.warn(
        `IG getUserProfile threw for igsid=${igsid}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * List IG Direct conversations.
   *
   * Endpoint: GET /v22.0/<ig-user-id>/conversations
   *   ?platform=instagram&fields=participants,updated_time,unread_count,
   *           messages.limit(1){message,from,created_time,id}
   */
  async listDmConversations(
    igUserId: string,
    accessToken: string,
    _since?: Date,
  ): Promise<DmConversationSummary[]> {
    // First: resolve our own username so we can robustly detect "self
    // conversations". Meta's IG API sometimes returns BOTH ID forms (the
    // `me.id` style and the legacy IG Business account ID) for the same
    // account in `participants.data`, which trips up a naive
    // `id !== igUserId` filter — the second copy of ourselves gets treated
    // as the conversation partner, then the downstream user_id lookup fails
    // with error_subcode 1772042 ("Given Instagram user ID is wrong").
    let selfUsername: string | undefined;
    try {
      const meRes = await fetch(
        `${this.instagramApiUrl}/me?fields=username&access_token=${encodeURIComponent(
          accessToken,
        )}`,
      );
      if (meRes.ok) {
        const me = (await meRes.json()) as { username?: string };
        selfUsername = me.username?.toLowerCase();
      }
    } catch {
      // Best-effort; we still apply the id filter below if username fetch
      // fails for any reason.
    }

    const url = new URL(`${this.instagramApiUrl}/${igUserId}/conversations`);
    url.searchParams.set('platform', 'instagram');
    // Phase 2.3 — request profile_pic so we can populate avatars in the
    // conversation list (previously list showed initials only). IG Business
    // Login surfaces profile_pic alongside username on participants.
    url.searchParams.set(
      'fields',
      'participants{id,username,name,profile_pic},updated_time,unread_count,messages.limit(1){message,from,created_time,id}',
    );
    url.searchParams.set('limit', '50');
    url.searchParams.set('access_token', accessToken);

    const res = await fetch(url.toString());
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(
        `IG listConversations failed for ig=${igUserId}: ${err}`,
      );
      throw new Error(`IG listConversations failed: ${res.status}`);
    }

    const data = (await res.json()) as {
      data?: Array<{
        id: string;
        participants?: {
          data: {
            id: string;
            username?: string;
            name?: string;
            profile_pic?: string;
          }[];
        };
        updated_time?: string;
        unread_count?: number;
        messages?: {
          data: Array<{
            id: string;
            message?: string;
            created_time?: string;
            from?: { id: string; username?: string };
          }>;
        };
      }>;
    };

    const summaries: DmConversationSummary[] = [];
    for (const thread of data.data ?? []) {
      const participants = thread.participants?.data ?? [];
      // "Other party" = the participant that is neither our igUserId nor
      // our own username. The double-check on username catches Meta's
      // dual-ID quirk where the same account appears twice with different
      // numeric IDs.
      const otherParty = participants.find((p) => {
        if (p.id === igUserId) return false;
        if (
          selfUsername &&
          p.username &&
          p.username.toLowerCase() === selfUsername
        ) {
          return false;
        }
        return true;
      });

      if (!otherParty) {
        // Phantom self-conversation — either both participants are us
        // (different ID forms), or the thread is genuinely empty. Skipping
        // silently avoids the IG 400 spam in poll logs.
        this.logger.debug(
          `IG listConversations: skipping self/empty thread ${thread.id} for ig=${igUserId}`,
        );
        continue;
      }

      const conversationId = `${igUserId}:${otherParty.id}`;
      const lastMessageEntry = thread.messages?.data?.[0];

      summaries.push({
        conversationId,
        participant: {
          platformId: otherParty.id,
          handle: otherParty.username ?? undefined,
          displayName: otherParty.name ?? otherParty.username ?? undefined,
          avatarUrl: otherParty.profile_pic ?? undefined,
        },
        lastMessageText: lastMessageEntry?.message ?? '',
        lastMessageAt: lastMessageEntry?.created_time
          ? new Date(lastMessageEntry.created_time)
          : thread.updated_time
            ? new Date(thread.updated_time)
            : new Date(),
        lastMessageFromMe: lastMessageEntry?.from?.id === igUserId,
        unreadCount: thread.unread_count ?? 0,
        metadata: { thread_id: thread.id },
      });
    }
    return summaries;
  }

  /**
   * Fetch messages in an IG conversation.
   * conversationId = `<igUserId>:<otherPartyIgsid>`.
   */
  async fetchDmThread(
    igUserId: string,
    accessToken: string,
    conversationId: string,
    _since?: Date,
    knownThreadId?: string,
  ): Promise<FetchedDm[]> {
    const [, otherPartyId] = conversationId.split(':');
    if (!otherPartyId) {
      throw new Error(`Invalid IG conversation id: ${conversationId}`);
    }

    // `_since` is unused on purpose, and the underscore is load-bearing:
    // Meta exposes no server-side time filter here. `Page Conversations`
    // states time-based pagination is not available, and for Instagram
    // the messages edge serves only "the 20 most recent messages in the
    // conversation" whatever `limit` is asked for. The saving therefore
    // has to come from not calling at all, which the poller now does by
    // skipping conversations with nothing newer than the cursor.

    // 1) Resolve thread_id from the other party's IGSID -- unless the
    //    caller already has it. The conversation list returns it as
    //    `metadata.thread_id`, and a thread id never changes, so taking
    //    it from there removes one API call per conversation per cycle.
    if (knownThreadId) {
      return this.fetchDmThreadMessages(
        igUserId,
        accessToken,
        conversationId,
        knownThreadId,
      );
    }

    const lookupUrl = new URL(
      `${this.instagramApiUrl}/${igUserId}/conversations`,
    );
    lookupUrl.searchParams.set('platform', 'instagram');
    lookupUrl.searchParams.set('user_id', otherPartyId);
    lookupUrl.searchParams.set('fields', 'id');
    lookupUrl.searchParams.set('access_token', accessToken);

    const lookupRes = await fetch(lookupUrl.toString());
    if (!lookupRes.ok) {
      throw new Error(
        `IG thread lookup failed: ${lookupRes.status} ${await lookupRes.text()}`,
      );
    }
    const lookupData = (await lookupRes.json()) as { data?: { id: string }[] };
    const threadId = lookupData.data?.[0]?.id;
    if (!threadId) return [];

    return this.fetchDmThreadMessages(
      igUserId,
      accessToken,
      conversationId,
      threadId,
    );
  }

  /**
   * Fetch the messages of an already-resolved IG thread.
   *
   * Split out of `fetchDmThread` so the poller can supply a thread id it
   * already holds (the conversation list returns it as
   * `metadata.thread_id`) instead of paying a lookup call per
   * conversation per cycle.
   */
  private async fetchDmThreadMessages(
    igUserId: string,
    accessToken: string,
    conversationId: string,
    threadId: string,
  ): Promise<FetchedDm[]> {
    // Fallback author id when a message omits `from` (same value the
    // caller parsed; re-derived here so this method stands alone).
    const [, otherPartyId] = conversationId.split(':');

    // 2) Fetch messages in that thread. IG's attachments shape mirrors FB:
    //    attachments{id,mime_type,image_data,video_data,file_url}.
    // Phase 2.3 — also request `from{profile_pic}` so each incoming message
    // carries the sender's avatar (drives bubble + thread header).
    const msgUrl = new URL(`${this.instagramApiUrl}/${threadId}/messages`);
    msgUrl.searchParams.set(
      'fields',
      'id,message,from{id,username,profile_pic},to,created_time,attachments{id,mime_type,name,image_data,video_data,file_url}',
    );
    // Meta serves only "the 20 most recent messages in the conversation"
    // for Instagram Messaging, so asking for 100 never returned 100 -- it
    // just made the request look bigger than it was.
    msgUrl.searchParams.set('limit', '20');
    msgUrl.searchParams.set('access_token', accessToken);

    const msgRes = await fetch(msgUrl.toString());
    if (!msgRes.ok) {
      throw new Error(
        `IG thread fetch failed: ${msgRes.status} ${await msgRes.text()}`,
      );
    }
    const msgData = (await msgRes.json()) as {
      data?: Array<{
        id: string;
        message?: string;
        created_time?: string;
        from?: { id: string; username?: string; profile_pic?: string };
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
      const fromMe = m.from?.id === igUserId;

      // Phase 2.3 — IG mirrors FB's attachment shape; normalize the same way.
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
              handle: m.from?.username ?? undefined,
              displayName: m.from?.username ?? undefined,
              avatarUrl: m.from?.profile_pic ?? undefined,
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
   * Send an IG Direct DM.
   * Endpoint: POST /v22.0/<ig-user-id>/messages
   *   body: { recipient: { id: igsid }, message: { text } }
   */
  /**
   * Delete an Instagram comment authored by our connected business account.
   * Phase 2.3. Endpoint: DELETE /{comment-id}?access_token=...
   */
  async deleteComment(
    accessToken: string,
    commentId: string,
  ): Promise<boolean> {
    const url = new URL(`${this.instagramApiUrl}/${commentId}`);
    url.searchParams.set('access_token', accessToken);
    const res = await fetch(url.toString(), { method: 'DELETE' });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`IG deleteComment failed: ${err}`);
      throw new Error(`Instagram delete failed: ${res.status} ${err}`);
    }
    return true;
  }

  /**
   * Hide (or unhide) a comment on our media.
   * Endpoint: POST /{ig-comment-id}?hide=true|false
   * https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-comment
   */
  async setCommentHidden(
    accessToken: string,
    commentId: string,
    hidden: boolean,
  ): Promise<void> {
    const url = new URL(`${this.instagramApiUrl}/${commentId}`);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('hide', String(hidden));
    const res = await fetch(url.toString(), { method: 'POST' });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`IG setCommentHidden failed: ${err}`);
      throw new Error(`Instagram hide failed: ${res.status} ${err}`);
    }
  }

  /**
   * Private reply to a comment: a DM addressed to the comment, once per
   * comment within 7 days.
   * https://developers.facebook.com/docs/instagram-platform/private-replies/
   */
  async sendPrivateReply(
    igUserId: string,
    accessToken: string,
    commentId: string,
    text: string,
  ): Promise<{ recipientId: string | null; messageId: string | null }> {
    const url = new URL(`${this.instagramApiUrl}/${igUserId}/messages`);
    url.searchParams.set('access_token', accessToken);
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
      this.logger.error(`IG private reply failed: ${err}`);
      throw new Error(`Instagram private reply failed: ${res.status} ${err}`);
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
        'Instagram private reply accepted without ' +
          (data.recipient_id ? 'a message_id' : 'a recipient_id'),
      );
    }
    return {
      recipientId: data.recipient_id ?? null,
      messageId: data.message_id ?? null,
    };
  }

  /**
   * Set our reaction on an Instagram message (`sender_action: react`), or
   * remove it (`unreact`, payload with the message id only) when `emoji` is
   * null. Repeating `react` with another emoji replaces ours.
   * https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/messaging-api/
   */
  async setDirectReaction(
    igUserId: string,
    accessToken: string,
    conversationId: string,
    messageId: string,
    emoji: string | null,
  ): Promise<void> {
    const [, recipientIgsid] = conversationId.split(':');
    if (!recipientIgsid) {
      throw new Error(`Invalid IG conversation id: ${conversationId}`);
    }
    const url = new URL(`${this.instagramApiUrl}/${igUserId}/messages`);
    url.searchParams.set('access_token', accessToken);
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientIgsid },
        sender_action: emoji ? 'react' : 'unreact',
        payload: emoji
          ? { message_id: messageId, reaction: emoji }
          : { message_id: messageId },
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`IG Direct reaction failed: ${err}`);
      throw new Error(`IG Direct reaction failed: ${res.status} ${err}`);
    }
  }

  async sendDirectMessage(
    igUserId: string,
    accessToken: string,
    conversationId: string,
    text: string,
    /** Meta's id of the message this one quotes; omitted = no quote. */
    replyToMid?: string,
  ): Promise<CreatedDm> {
    const [, recipientIgsid] = conversationId.split(':');
    if (!recipientIgsid) {
      throw new Error(`Invalid IG conversation id: ${conversationId}`);
    }

    const url = new URL(`${this.instagramApiUrl}/${igUserId}/messages`);
    url.searchParams.set('access_token', accessToken);

    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientIgsid },
        message: { text },
        // Top-level, beside `message`, per Instagram's "Send a reply" sample.
        ...(replyToMid ? { reply_to: { mid: replyToMid } } : {}),
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`IG Direct send failed: ${err}`);
      throw new Error(`IG Direct send failed: ${res.status} ${err}`);
    }

    const data = (await res.json()) as {
      message_id?: string;
      recipient_id?: string;
    };
    if (!data.message_id) {
      throw new Error('IG Direct send: no message_id returned');
    }

    return {
      conversationId: `${igUserId}:${recipientIgsid}`,
      platformItemId: data.message_id,
      text,
      platformCreatedAt: new Date(),
    };
  }

  /**
   * Send an Instagram Direct message with a media attachment (image / video /
   * audio). IG mirrors the Messenger attachment shape — attachment.type +
   * payload.url with a public URL. Phase 2.3.
   *
   * IG limitation: one attachment per message; text + image in the same
   * message is NOT supported by the API (returns error). Caller sends a
   * separate text message after the attachment if needed.
   */
  async sendDirectAttachmentMessage(
    igUserId: string,
    accessToken: string,
    conversationId: string,
    attachment: {
      /** `file` is a PDF: the only document Instagram messaging takes. */
      kind: 'image' | 'video' | 'audio' | 'file';
      url: string;
    },
    text?: string,
    /** Quoted by the attachment only: the follow-up text is not a reply. */
    replyToMid?: string,
  ): Promise<CreatedDm> {
    const [, recipientIgsid] = conversationId.split(':');
    if (!recipientIgsid) {
      throw new Error(`Invalid IG conversation id: ${conversationId}`);
    }

    const url = new URL(`${this.instagramApiUrl}/${igUserId}/messages`);
    url.searchParams.set('access_token', accessToken);

    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientIgsid },
        message: {
          attachment: {
            type: attachment.kind,
            payload: { url: attachment.url },
          },
        },
        ...(replyToMid ? { reply_to: { mid: replyToMid } } : {}),
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      this.logger.error(`IG Direct attachment send failed: ${err}`);
      throw new Error(`IG Direct attachment send failed: ${res.status} ${err}`);
    }

    const data = (await res.json()) as { message_id?: string };
    if (!data.message_id) {
      throw new Error('IG Direct attachment send: no message_id returned');
    }

    // The text's id is an alias of the attachment's, which the row is
    // stored under.
    let textMid: string | null = null;
    if (text && text.trim()) {
      const sent = await this.sendDirectMessage(
        igUserId,
        accessToken,
        conversationId,
        text.trim(),
      );
      textMid = sent.platformItemId;
    }

    return {
      conversationId: `${igUserId}:${recipientIgsid}`,
      platformItemId: data.message_id,
      text: text ?? '',
      platformCreatedAt: new Date(),
      ...(textMid ? { platformAliasIds: [textMid] } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Instagram comment shapes
// ---------------------------------------------------------------------------

export interface InstagramCommentRaw {
  id: string;
  text?: string;
  timestamp: string;
  username?: string;
  like_count?: number;
  from?: { id?: string; username?: string };
  replies?: { data: InstagramCommentRaw[] };
}

export interface InstagramComment {
  id: string;
  parentId: string | null;
  message: string;
  createdAt: Date;
  likeCount: number;
  author: { id: string; name: string };
}
