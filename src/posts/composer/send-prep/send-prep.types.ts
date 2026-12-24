// Ported from socialmedia-frontend src/features/composer-v2/lib/variation-picks.ts
// and channel-media.ts (their `VariationSource` / `ChannelMediaSource`) at
// 919a8f5e; keep in sync.
//
// The FE names the body shape `VariationSource`; here it is `VariationBody`,
// because the backend's `VariationSource` (`posts/lib/rotating-variations.ts`)
// is already the name of one rotating channel's caption-with-groups.

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';
import type { RecurrenceRule } from '../../lib/recurrence';
import type {
  BaseContent,
  ChannelTarget,
  PlatformOverride,
  PlatformOverrides,
} from '../types/draft.types';

/** The parts of a publish/schedule body the variation steps read. */
export interface VariationBody {
  base: Pick<BaseContent, 'text'>;
  perPlatform?: PlatformOverrides;
  channels?: Array<Pick<ChannelTarget, 'platform'>>;
}

/** The parts of a publish/schedule body the media step reads. */
export interface ChannelMediaBody {
  base: Pick<BaseContent, 'mediaItems'>;
  perPlatform?: PlatformOverrides;
  channels?: Array<Pick<ChannelTarget, 'platform'>>;
}

/**
 * Everything `prepareComposerSend` reads: the publish body
 * (`PublishDraftDto`) and the schedule body (`ScheduleDraftDto`) both fit.
 */
export interface ComposerSendBody extends VariationBody, ChannelMediaBody {
  base: Pick<BaseContent, 'text' | 'mediaItems'>;
  /** Top-level on the schedule body only; the publish body never has it. */
  recurrence?: RecurrenceRule;
}

/**
 * One channel's entry with its fields untyped.
 *
 * `PlatformOverrides` names ten platforms, each with its own fields type, and
 * has no index signature; `ChannelTarget.platform` is any `SupportedPlatform`.
 * These steps only ever touch `overrides.text`, `overrides.mediaItems`,
 * `platformSpecific.thread` and the two send-only keys, so they read and write
 * the map through this one loose shape (`overridesMap` / `asPlatformOverrides`).
 */
export type SendOverride = PlatformOverride<Record<string, unknown>>;

export type SendOverrideMap = Partial<Record<SupportedPlatform, SendOverride>>;

/** `perPlatform`, read by any platform key. */
export function overridesMap(
  perPlatform: PlatformOverrides | undefined,
): SendOverrideMap | undefined {
  return perPlatform as unknown as SendOverrideMap | undefined;
}

/** The loose map back as the DTO's `perPlatform`. */
export function asPlatformOverrides(map: SendOverrideMap): PlatformOverrides {
  return map as unknown as PlatformOverrides;
}

/**
 * The platforms on the post, in the order they were added — the order the
 * rotation deals variations in. Duplicates (two Facebook Pages) count once.
 */
export function platformsOf(body: {
  channels?: Array<Pick<ChannelTarget, 'platform'>>;
}): SupportedPlatform[] {
  return [...new Set((body.channels ?? []).map((c) => c.platform))];
}

/** An entry for a channel that had none: following the shared draft. */
export function bareEntry(): SendOverride {
  return { inheritsFromBase: true, overrides: {}, platformSpecific: {} };
}
