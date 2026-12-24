// Ported from socialmedia-frontend src/features/composer-v2/lib/variation-picks.ts
// at 919a8f5e; keep in sync.
//
// Hand-rolled: the `{a|b}` grammar and the order its wordings are dealt in are
// our own publishing rule (see `posts/lib/rotating-variations.ts`).
//
// What is ported: everything a SEND reads — `channelCaption`,
// `variationIndexFor`, `resolvedChannelCaption`, `withResolvedVariations`,
// `variationSourcesFor`, `withVariationSources`, and `withVariationPick` (so a
// server-side author can pin a wording the way the composer's picker does).
// Left out: `rotatingVariationCount` / `variationCountFor`, which only count
// wordings for the Repeat panel's label and send nothing.
//
// No browser-only state: the pick is deterministic, never random. A channel
// publishes its own `variationPick` when it has one, else its PLATFORM's place
// among the post's channels in array order — so a caller must keep
// `channels` in the order they were added, exactly as the composer does.
//
// The grammar itself (`resolveVariationAt`, `hasVariations`) is not copied a
// third time: the backend's `rotating-variations.ts` already holds the
// composer's `caption-variations.ts` character for character (its spec uses
// the composer's vectors). One difference, unreachable from here: it floors a
// fractional `k`, the FE does not; every index this file passes is an integer.

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';
import type { RecurrenceRule } from '../../lib/recurrence';
import {
  hasVariations,
  resolveVariationAt,
  type VariationSources,
} from '../../lib/rotating-variations';
import type { PlatformOverrides } from '../types/draft.types';
import {
  asPlatformOverrides,
  bareEntry,
  overridesMap,
  platformsOf,
  type SendOverride,
  type SendOverrideMap,
  type VariationBody,
} from './send-prep.types';

/** The caption this channel would publish, braces and all. */
export function channelCaption(
  body: VariationBody,
  platform: SupportedPlatform,
): string {
  return (
    overridesMap(body.perPlatform)?.[platform]?.overrides?.text ??
    body.base.text ??
    ''
  );
}

/** A pick the composer would honour: a non-negative integer. */
function pickOf(
  body: VariationBody,
  platform: SupportedPlatform,
): number | undefined {
  const pick = overridesMap(body.perPlatform)?.[platform]?.variationPick;
  return typeof pick === 'number' && Number.isInteger(pick) && pick >= 0
    ? pick
    : undefined;
}

/**
 * Which variation (0-based) this channel publishes.
 *
 * The channel's own pick when it has one; otherwise its place among the
 * post's channels — "Each channel gets a different variation. Repeats rotate
 * through them." Per PLATFORM, because that is the granularity `perPlatform`
 * has: two Facebook Pages on one post publish the same wording.
 */
export function variationIndexFor(
  body: VariationBody,
  platform: SupportedPlatform,
): number {
  return (
    pickOf(body, platform) ?? Math.max(0, platformsOf(body).indexOf(platform))
  );
}

/** The caption this channel actually publishes. */
export function resolvedChannelCaption(
  body: VariationBody,
  platform: SupportedPlatform,
): string {
  return resolveVariationAt(
    channelCaption(body, platform),
    variationIndexFor(body, platform),
  );
}

/** A channel's thread posts, when its fields hold a thread. */
function threadOf(
  override: SendOverride | undefined,
): Array<{ text?: string }> | undefined {
  const thread = override?.platformSpecific?.thread;
  return Array.isArray(thread)
    ? (thread as Array<{ text?: string }>)
    : undefined;
}

/**
 * The body to SEND, with every channel's `{a|b}` groups resolved.
 *
 * The wording each channel gets is written into that channel's
 * `overrides.text`, which `PayloadResolverService` and `channelContent`
 * already prefer over the base regardless of `inheritsFromBase` — so a
 * following channel is not split from the shared draft. A thread's posts are
 * resolved with the same index, so post 1 and the caption agree.
 *
 * Returns the same object when nothing has a group.
 */
export function withResolvedVariations<T extends VariationBody>(body: T): T {
  let perPlatform: SendOverrideMap | undefined;
  for (const platform of platformsOf(body)) {
    const current = overridesMap(body.perPlatform)?.[platform];
    const text = channelCaption(body, platform);
    const thread = threadOf(current);
    const hasThreadGroups = thread?.some((p) => hasVariations(p.text ?? ''));
    if (!hasVariations(text) && !hasThreadGroups) continue;

    const index = variationIndexFor(body, platform);
    const base: SendOverride = current ?? bareEntry();
    const next: SendOverride = {
      ...base,
      overrides: { ...base.overrides, text: resolveVariationAt(text, index) },
    };
    if (thread && hasThreadGroups) {
      next.platformSpecific = {
        ...base.platformSpecific,
        thread: thread.map((p) => ({
          ...p,
          text: resolveVariationAt(p.text ?? '', index),
        })),
      };
    }
    perPlatform = {
      ...(perPlatform ?? overridesMap(body.perPlatform)),
      [platform]: next,
    };
  }
  return perPlatform
    ? { ...body, perPlatform: asPlatformOverrides(perPlatform) }
    : body;
}

/**
 * "Use your variations" on a repeat: each rotating channel's caption WITH its
 * groups, and the wording this post publishes, for the series to keep
 * (`posts/lib/rotating-variations.ts`).
 *
 * A picked channel is left out (its pick holds on every post), and so is a
 * channel with no group anywhere.
 */
export function variationSourcesFor(
  body: VariationBody,
): VariationSources | undefined {
  let out: VariationSources | undefined;
  for (const platform of platformsOf(body)) {
    if (pickOf(body, platform) !== undefined) continue;
    const text = channelCaption(body, platform);
    const thread = threadOf(overridesMap(body.perPlatform)?.[platform])?.map(
      (p) => p.text ?? '',
    );
    if (!hasVariations(text) && !thread?.some(hasVariations)) continue;
    out = {
      ...out,
      [platform]: {
        text,
        ...(thread ? { thread } : {}),
        index: variationIndexFor(body, platform),
      },
    };
  }
  return out;
}

/**
 * The schedule body with `variationSources` when its repeat rotates, read
 * BEFORE `withResolvedVariations` takes the braces out. The same object
 * otherwise.
 */
export function withVariationSources<
  T extends VariationBody & { recurrence?: RecurrenceRule },
>(body: T): T & { variationSources?: VariationSources } {
  if (!body.recurrence?.rotateVariations) return body;
  const variationSources = variationSourcesFor(body);
  return variationSources ? { ...body, variationSources } : body;
}

/**
 * `perPlatform` with this channel's pick set — or cleared, with `null`, so
 * the channel goes back to its place in the rotation. A pick is not an edit:
 * it leaves `inheritsFromBase` and the overrides alone.
 */
export function withVariationPick(
  perPlatform: PlatformOverrides | undefined,
  platform: SupportedPlatform,
  pick: number | null,
): PlatformOverrides {
  const map = overridesMap(perPlatform);
  const next: SendOverride = { ...(map?.[platform] ?? bareEntry()) };
  if (pick === null) delete next.variationPick;
  else next.variationPick = pick;
  return asPlatformOverrides({ ...map, [platform]: next });
}
