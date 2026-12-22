import { Injectable } from '@nestjs/common';
import {
  BasePublisher,
  PartialPublishError,
  PublishOptions,
  PublishResult,
} from './base.publisher';
import { PinterestService } from '../../channels/services/pinterest.service';
import {
  MediaItem,
  PublishItemResult,
} from '../../drizzle/schema/posts.schema';
import { SupportedPlatform } from '../../drizzle/schema/channels.schema';
import { normalizeWebLink } from '../../common/net/web-link';

@Injectable()
export class PinterestPublisher extends BasePublisher {
  readonly platform: SupportedPlatform = 'pinterest';

  constructor(private readonly pinterestService: PinterestService) {
    super();
  }

  validate(options: PublishOptions): void {
    const { mediaItems, metadata } = options;

    // Pinterest requires media (image or video)
    if (mediaItems.length === 0) {
      throw new Error('Pinterest pins require an image or video');
    }

    // Pinterest requires a board ID. Composer sends it as `boardId`
    // (matches the validator + frontend PinterestFields); accept the legacy
    // `pinterestBoardId` too in case anything still emits the old name.
    const boardId = resolveBoardId(metadata);
    if (!boardId) {
      throw new Error('Pinterest board ID is required');
    }

    // Check media type
    const mediaType = mediaItems[0].type;
    if (mediaType !== 'image' && mediaType !== 'video') {
      throw new Error('Pinterest pins only support images and videos');
    }

    // The title is optional: PinCreate needs only a board and media, and a
    // Pin with no title publishes (it shows none in the feed). Requiring
    // one blocked a customer's posts (2026-12-20). At most 100 characters.
    const title = pickTitle(metadata);
    if (title && title.length > 100) {
      throw new Error('Pinterest pin title cannot exceed 100 characters');
    }

    // Pinterest's own cap on `description`. Refused rather than cut: the
    // composer stops typing at 800, so a longer one came from somewhere
    // else, and a quietly shortened Pin is not what anyone wrote.
    // The destination link: a web address of at most 2048 characters
    // (`PinCreate.link`, v5 OpenAPI). Refused here with the reason rather
    // than as Pinterest's 400 after the media is uploaded.
    // `www.example.com` is taken as https://www.example.com (see
    // `normalizeWebLink`); only something that is no web address is refused.
    const typedLink: unknown = metadata?.destinationLink ?? metadata?.link;
    if (typeof typedLink === 'string' && typedLink.trim()) {
      const link = normalizeWebLink(typedLink);
      if (!link) {
        throw new Error(
          'Pinterest pin link is not a web address, like www.example.com',
        );
      }
      if (link.length > 2048) {
        throw new Error('Pinterest pin link cannot exceed 2048 characters');
      }
    }

    if (pickDescription(metadata).length > PINTEREST_MAX_DESCRIPTION) {
      throw new Error(
        `Pinterest pin description cannot exceed ${PINTEREST_MAX_DESCRIPTION} characters`,
      );
    }
  }

  supportsMediaTypes(mediaItems: MediaItem[]): boolean {
    // Pinterest supports images and videos
    return mediaItems.every((m) => m.type === 'image' || m.type === 'video');
  }

  async publish(options: PublishOptions): Promise<PublishResult> {
    const { mediaItems, accessToken, metadata, previousItemResults } = options;

    this.validate(options);

    const boardId = resolveBoardId(metadata)!;
    // No title is sent as none. It used to fall back to the first 100
    // characters of the caption (or "Pin"), which the Pin then showed as a
    // title nobody wrote.
    const title = pickTitle(metadata);
    // Composer sends `destinationLink` (matches the frontend PinterestFields).
    // Accept legacy `link` too for backwards compat. Sent as the web address
    // the person meant: `www.example.com` goes out with its https://.
    const link =
      normalizeWebLink(metadata?.destinationLink ?? metadata?.link) ??
      undefined;
    const mediaType = mediaItems[0].type as 'image' | 'video';

    // The Pin card's own Description field, and nothing else: see
    // `pickDescription`.
    const description = pickDescription(metadata);

    // Pinterest's `multiple_image_urls` source takes 2 to 5 images, so a
    // multi-image pin is a carousel rather than several pins. Only images:
    // the union has no mixed-media variant, and a video is its own upload
    // flow entirely.
    //
    // The composer offers two modes for several images: an explicit carousel
    // (this), or - the default - one Pin per image (below).
    const extraImageUrls =
      mediaType === 'image' && metadata?.asCarousel === true
        ? mediaItems
            .slice(1)
            .filter((m) => m.type === 'image')
            .map((m) => m.url)
        : [];

    // One Pin per image: several images that are NOT an explicit carousel.
    // Each Pin carries the same title, description, link, board, section and
    // disclosure, and its own photo's alt text.
    const images = mediaItems.filter((m) => m.type === 'image');
    if (
      mediaType === 'image' &&
      metadata?.asCarousel !== true &&
      images.length > 1
    ) {
      return this.publishPinPerImage(images, previousItemResults, (image) =>
        this.pinterestService.createPin(
          accessToken,
          boardId,
          title,
          description,
          image.url,
          {
            link,
            mediaType: 'image',
            altText: pickAltText(metadata, [image]),
            aiModified: metadata?.aiModified === true,
            boardSectionId:
              typeof metadata?.boardSectionId === 'string'
                ? metadata.boardSectionId.trim() || undefined
                : undefined,
            dominantColor: pickDominantColor(metadata),
          },
        ),
      );
    }

    const result = await this.pinterestService.createPin(
      accessToken,
      boardId,
      title,
      description,
      mediaItems[0].url,
      {
        link,
        mediaType,
        // The composer uploads the chosen frame and stores its URL here.
        // `coverFrameSec` is the same choice as a second: the service
        // sends it as the key frame when no URL arrived (an older draft,
        // or a frame that could not be uploaded).
        videoCoverImageUrl:
          typeof metadata?.videoCoverImageUrl === 'string'
            ? metadata.videoCoverImageUrl.trim() || undefined
            : undefined,
        coverKeyFrameSec:
          typeof metadata?.coverFrameSec === 'number'
            ? metadata.coverFrameSec
            : undefined,
        // A pin carries ONE alt text, and the composer writes alt text on
        // each media item rather than into the Pinterest panel — its row
        // is read-only and says "From each photo". So the pinned image's
        // own alt text is the real source; `metadata.altText` is only an
        // override for anything that still sets it that way.
        altText: pickAltText(metadata, mediaItems),
        aiModified: metadata?.aiModified === true,
        boardSectionId:
          typeof metadata?.boardSectionId === 'string'
            ? metadata.boardSectionId.trim() || undefined
            : undefined,
        extraImageUrls,
        dominantColor: pickDominantColor(metadata),
      },
    );

    this.logger.log(`Published to Pinterest: ${result.pinId}`);

    return {
      platformPostId: result.pinId,
      platformPostUrl: result.pinUrl,
    };
  }

  /**
   * Publishes each image as its own Pin, in order.
   *
   * The channel has ONE platformPostId, so it is the first image's Pin; every
   * Pin is in `itemResults`. An image already published by an earlier
   * attempt (same url in `previous`) is NOT published again - its Pin is
   * carried over. A failure part-way throws PartialPublishError carrying the
   * Pins that did go out, so the caller stores them and the retry resumes.
   */
  private async publishPinPerImage(
    images: MediaItem[],
    previous: PublishItemResult[] | undefined,
    createPin: (
      image: MediaItem,
    ) => Promise<{ pinId: string; pinUrl?: string }>,
  ): Promise<PublishResult> {
    const done = new Map(
      (previous ?? [])
        .filter((r) => r && typeof r.platformPostId === 'string')
        .map((r) => [r.mediaUrl, r]),
    );
    const results: PublishItemResult[] = [];

    for (const [i, image] of images.entries()) {
      const prior = done.get(image.url);
      if (prior) {
        results.push(prior);
        continue;
      }
      try {
        const pin = await createPin(image);
        results.push({
          mediaUrl: image.url,
          platformPostId: pin.pinId,
          ...(pin.pinUrl ? { platformPostUrl: pin.pinUrl } : {}),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Pinterest Pin ${i + 1} of ${images.length} failed after ${results.length} went out: ${reason}`,
        );
        // Nothing went out: the plain error, exactly as a single Pin fails.
        if (results.length === 0) throw err;
        throw new PartialPublishError(reason, results);
      }
    }

    this.logger.log(
      `Published ${results.length} Pins to Pinterest: ${results.map((r) => r.platformPostId).join(', ')}`,
    );
    return {
      platformPostId: results[0].platformPostId,
      platformPostUrl: results[0].platformPostUrl,
      itemResults: results,
    };
  }
}

/**
 * The alt text for the pin, or undefined.
 *
 * The composer stores alt text per media item (`DraftMediaItem.altText`,
 * set in the photo editor), not in the Pinterest panel — the panel's row
 * is read-only and reads "From each photo". A pin takes a single
 * `alt_text`, so the FIRST image's is the one that applies; on a carousel
 * the others have nowhere to go, since `multiple_image_urls` items carry
 * only a url.
 */
function pickAltText(
  metadata: Record<string, any> | undefined,
  mediaItems: MediaItem[],
): string | undefined {
  const fromPanel =
    typeof metadata?.altText === 'string' ? metadata.altText.trim() : '';
  if (fromPanel) return fromPanel;

  const fromMedia = mediaItems[0]?.altText;
  return typeof fromMedia === 'string' && fromMedia.trim()
    ? fromMedia.trim()
    : undefined;
}

/**
 * The Pin's `dominant_color`, as Pinterest writes one ("#6E7874"), or
 * undefined. Anything that is not a six-digit hex is not sent: an unknown
 * shape is one more field the create call could reject the Pin over.
 */
export function pickDominantColor(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const raw = metadata?.dominantColor;
  if (typeof raw !== 'string') return undefined;
  const match = raw.trim().match(/^#?([0-9a-f]{6})$/i);
  return match ? `#${match[1].toUpperCase()}` : undefined;
}

/** Pinterest's limit on a Pin's `description`. */
export const PINTEREST_MAX_DESCRIPTION = 800;

/** The Pin's own title, trimmed; `undefined` when there is none. */
export function pickTitle(
  metadata: Record<string, any> | undefined,
): string | undefined {
  const title: unknown = metadata?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : undefined;
}

/**
 * The Pin's description: the Pin card's own Description field.
 *
 * Never the shared caption (`content`). The Pin card has no caption - it
 * draws a title and a description - so an empty description used to fall
 * back to the shared caption: text the Pin card never showed, and never
 * measured against Pinterest's 800. What is sent is what the card shows,
 * which for an empty field is no description.
 */
export function pickDescription(
  metadata: Record<string, unknown> | undefined,
): string {
  const fromPanel = metadata?.description;
  return typeof fromPanel === 'string' ? fromPanel : '';
}

/**
 * Resolve the board ID from the composer metadata, accepting both the
 * canonical `boardId` field (frontend PinterestFields) and the legacy
 * `pinterestBoardId` name in case anything still emits it.
 */
function resolveBoardId(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!metadata) return undefined;
  const fromCanonical = metadata.boardId;
  if (typeof fromCanonical === 'string' && fromCanonical.trim().length > 0) {
    return fromCanonical;
  }
  const fromLegacy = metadata.pinterestBoardId;
  if (typeof fromLegacy === 'string' && fromLegacy.trim().length > 0) {
    return fromLegacy;
  }
  return undefined;
}
