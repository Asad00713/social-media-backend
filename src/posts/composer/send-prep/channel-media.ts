// Ported from socialmedia-frontend src/features/composer-v2/lib/channel-media.ts
// at 919a8f5e; keep in sync.
//
// Hand-rolled: this is our own draft shape and our own publish contract (a
// channel's `overrides.mediaItems`), not a general problem a package solves.
//
// What is ported: `mediaForChannel`, `withChannelMedia` (the send step) and
// its inverse `withoutResolvedChannelMedia` (a stored post read back as the
// draft it was). Left out: `variantGroups` / `rerenderVariants`, which
// re-render a channel's copy in the browser's editor (canvas) after a crop or
// trim. The copies themselves (`channelVariants`) are therefore only ever
// MADE by the web editor; a server-side author sends none, and this step is
// then a no-op that returns the body as it came.

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';
import type { DraftMediaItem, PlatformOverrides } from '../types/draft.types';
import {
  asPlatformOverrides,
  bareEntry,
  overridesMap,
  platformsOf,
  type ChannelMediaBody,
  type SendOverride,
  type SendOverrideMap,
} from './send-prep.types';

/**
 * The media list as `platform` publishes it: each item that has a copy for
 * this channel replaced by that copy. Everything else about the item (alt
 * text, tags, focal point, Library id) stays — only the file differs.
 *
 * The same array when no item has a copy for this channel.
 */
export function mediaForChannel(
  items: readonly DraftMediaItem[],
  platform: SupportedPlatform,
): DraftMediaItem[] {
  if (!items.some((item) => item.channelVariants?.[platform])) {
    return items as DraftMediaItem[];
  }
  return items.map((item) => {
    const copy = item.channelVariants?.[platform];
    if (!copy) return item;
    // The copy IS this channel's file; the other channels' copies mean
    // nothing in this channel's list.
    const out: DraftMediaItem = { ...item, ...copy };
    delete out.channelVariants;
    return out;
  });
}

/**
 * The body to SEND, with every channel's own media copies swapped into that
 * channel's `overrides.mediaItems` — the key both publish paths read
 * (`PayloadResolverService`: `ov.mediaItems ?? draft.base.mediaItems`, and
 * the scheduled job's `channelContent`), neither checking `inheritsFromBase`.
 *
 * What the entry held before is kept on it as `unresolvedMedia`, so the
 * stored post can be reopened as the draft it was
 * (`withoutResolvedChannelMedia`).
 *
 * Returns the same object when no item has a copy for any channel on the post.
 */
export function withChannelMedia<T extends ChannelMediaBody>(body: T): T {
  let perPlatform: SendOverrideMap | undefined;
  for (const platform of platformsOf(body)) {
    const current = overridesMap(body.perPlatform)?.[platform];
    const own = current?.overrides?.mediaItems;
    const list = own ?? body.base.mediaItems ?? [];
    const resolved = mediaForChannel(list, platform);
    if (resolved === list) continue;

    const entry: SendOverride = current ?? bareEntry();
    const next: SendOverride = {
      ...entry,
      overrides: { ...entry.overrides, mediaItems: resolved },
      unresolvedMedia: own
        ? { items: own }
        : current
          ? {}
          : { isNewEntry: true },
    };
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
 * A stored post's per-channel entries as the composer edits them: every swap
 * `withChannelMedia` made undone, from the `unresolvedMedia` it left behind.
 * Entries without one are returned untouched, and so is the whole map when
 * none has one.
 */
export function withoutResolvedChannelMedia(
  perPlatform: PlatformOverrides | undefined,
): PlatformOverrides | undefined {
  const map = overridesMap(perPlatform);
  if (!map) return perPlatform;
  let out: SendOverrideMap | undefined;
  for (const key of Object.keys(map) as SupportedPlatform[]) {
    const entry = map[key];
    if (!entry?.unresolvedMedia) continue;

    const { unresolvedMedia, ...rest } = entry;
    const overrides = { ...(rest.overrides ?? {}) };
    if (unresolvedMedia.items) overrides.mediaItems = unresolvedMedia.items;
    else delete overrides.mediaItems;
    const restored: SendOverride = { ...rest, overrides };

    out = { ...(out ?? map) };
    if (unresolvedMedia.isNewEntry && isBareEntry(restored)) delete out[key];
    else out[key] = restored;
  }
  return out ? asPlatformOverrides(out) : perPlatform;
}

/** An entry that says nothing: following the shared draft, no edits, no settings. */
function isBareEntry(entry: SendOverride): boolean {
  const { inheritsFromBase, overrides, platformSpecific, ...others } = entry;
  return (
    inheritsFromBase !== false &&
    Object.keys(overrides ?? {}).length === 0 &&
    Object.keys(platformSpecific ?? {}).length === 0 &&
    Object.values(others).every((value) => value === undefined)
  );
}
