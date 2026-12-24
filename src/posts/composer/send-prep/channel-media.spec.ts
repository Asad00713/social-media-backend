// Ported from socialmedia-frontend
// src/features/composer-v2/lib/channel-media.test.ts at 919a8f5e; keep in
// sync. `variantGroups` / `rerenderVariants` are not ported (browser editor),
// and the watermark editor's `keptVariants` is replaced by the result it
// produces: the item without that channel's copy.

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';
import type { DraftMediaItem, PlatformOverrides } from '../types/draft.types';
import {
  mediaForChannel,
  withChannelMedia,
  withoutResolvedChannelMedia,
} from './channel-media';

const CLEAN = {
  id: 'clean',
  url: 'https://cdn/clean.jpg',
  width: 800,
  height: 1000,
  sizeBytes: 10,
};

const marked = (over: Partial<DraftMediaItem> = {}): DraftMediaItem => ({
  id: 'marked',
  type: 'image',
  url: 'https://cdn/marked.jpg',
  width: 800,
  height: 1000,
  sizeBytes: 12,
  altText: 'A cake',
  libraryItemId: 'lib-1',
  channelVariants: { tiktok: CLEAN, instagram: CLEAN },
  ...over,
});

const plain: DraftMediaItem = {
  id: 'plain',
  type: 'image',
  url: 'https://cdn/plain.jpg',
  sizeBytes: 5,
};

/** Any platform's entry, typed loosely as the composer's map is. */
function pp(map: Record<string, unknown>): PlatformOverrides {
  return map as PlatformOverrides;
}

const body = (
  platforms: SupportedPlatform[],
  mediaItems: DraftMediaItem[],
  perPlatform?: PlatformOverrides,
) => ({
  base: { mediaItems },
  perPlatform,
  channels: platforms.map((platform) => ({ platform })),
});

describe('mediaForChannel', () => {
  it('swaps in the channel copy and keeps everything else about the item', () => {
    const [out] = mediaForChannel([marked()], 'tiktok');
    expect(out).toEqual({
      id: 'clean',
      type: 'image',
      url: 'https://cdn/clean.jpg',
      width: 800,
      height: 1000,
      sizeBytes: 10,
      altText: 'A cake',
      libraryItemId: 'lib-1',
    });
    expect(out).not.toHaveProperty('channelVariants');
  });

  it('a channel without a copy keeps the shared item, and the list is the same object', () => {
    const list = [marked(), plain];
    expect(mediaForChannel(list, 'facebook')).toBe(list);
  });

  it('a copy without a size keeps the shared size (a video copy)', () => {
    const [out] = mediaForChannel(
      [
        marked({
          channelVariants: { tiktok: { id: 'v', url: 'u', sizeBytes: 1 } },
        }),
      ],
      'tiktok',
    );
    expect(out).toMatchObject({ id: 'v', url: 'u', width: 800, height: 1000 });
  });

  it('does not change the items it was given', () => {
    const item = marked();
    mediaForChannel([item], 'tiktok');
    expect(item.id).toBe('marked');
    expect(item.channelVariants?.tiktok).toEqual(CLEAN);
  });
});

describe('withChannelMedia', () => {
  it("writes a channel's own copy into ITS overrides.mediaItems, in order", () => {
    const sent = withChannelMedia(
      body(['facebook', 'tiktok'], [plain, marked()]),
    );
    expect(
      sent.perPlatform?.tiktok?.overrides.mediaItems?.map((m) => m.id),
    ).toEqual(['plain', 'clean']);
    // Follows the shared draft still: the swap is not an edit.
    expect(sent.perPlatform?.tiktok?.inheritsFromBase).toBe(true);
    expect(sent.perPlatform?.tiktok?.unresolvedMedia).toEqual({
      isNewEntry: true,
    });
  });

  it('channels on the shared watermark keep the shared item (no override written)', () => {
    const sent = withChannelMedia(body(['facebook', 'tiktok'], [marked()]));
    expect(sent.perPlatform?.facebook).toBeUndefined();
    expect(sent.base.mediaItems[0].id).toBe('marked');
  });

  it('switching a channel back on restores the shared item for it at send', () => {
    const item = marked();
    const before = withChannelMedia(body(['instagram', 'tiktok'], [item]));
    expect(before.perPlatform?.instagram?.overrides.mediaItems?.[0].id).toBe(
      'clean',
    );

    // The editor's Done with Instagram switched back on: its copy is gone.
    const next = { ...item, channelVariants: { tiktok: CLEAN } };
    const after = withChannelMedia(body(['instagram', 'tiktok'], [next]));
    expect(after.perPlatform?.instagram).toBeUndefined();
    expect(after.perPlatform?.tiktok?.overrides.mediaItems?.[0].id).toBe(
      'clean',
    );
  });

  it('a body with no copies goes out as the same object', () => {
    const b = body(['facebook'], [plain]);
    expect(withChannelMedia(b)).toBe(b);
  });

  it('only channels on the post: a copy for a channel that is not there is ignored', () => {
    const b = body(['facebook'], [marked()]);
    expect(withChannelMedia(b)).toBe(b);
  });

  it("resolves a customised channel's OWN list, and keeps its other keys", () => {
    const own = [marked({ id: 'own' })];
    const sent = withChannelMedia(
      body(
        ['instagram'],
        [plain],
        pp({
          instagram: {
            inheritsFromBase: false,
            overrides: { text: 'IG caption', mediaItems: own },
            platformSpecific: { postType: 'post' },
          },
        }),
      ),
    );
    const ig = sent.perPlatform?.instagram;
    expect(ig?.overrides.mediaItems?.map((m) => m.id)).toEqual(['clean']);
    expect(ig?.overrides.text).toBe('IG caption');
    expect(ig?.inheritsFromBase).toBe(false);
    expect(ig?.unresolvedMedia).toEqual({ items: own });
  });

  it('does not change the body it was given', () => {
    const b = body(['tiktok'], [marked()]);
    const snapshot = JSON.stringify(b);
    withChannelMedia(b);
    expect(JSON.stringify(b)).toBe(snapshot);
  });
});

describe('withoutResolvedChannelMedia — a stored post reopened', () => {
  it('drops an entry that existed only to carry the swap', () => {
    const sent = withChannelMedia(body(['facebook', 'tiktok'], [marked()]));
    expect(withoutResolvedChannelMedia(sent.perPlatform)).toEqual({});
  });

  it("restores a customised channel's own list", () => {
    const own = [marked({ id: 'own' })];
    const before = pp({
      instagram: {
        inheritsFromBase: false,
        overrides: { text: 'IG', mediaItems: own },
        platformSpecific: {},
      },
    });
    const sent = withChannelMedia(body(['instagram'], [plain], before));
    expect(withoutResolvedChannelMedia(sent.perPlatform)).toEqual(before);
  });

  it('an existing entry without its own media gets mediaItems removed, the rest kept', () => {
    const before = pp({
      tiktok: {
        inheritsFromBase: true,
        overrides: {},
        platformSpecific: { privacy: 'PUBLIC_TO_EVERYONE' },
      },
    });
    const sent = withChannelMedia(body(['tiktok'], [marked()], before));
    expect(sent.perPlatform?.tiktok?.overrides.mediaItems?.[0].id).toBe(
      'clean',
    );
    expect(withoutResolvedChannelMedia(sent.perPlatform)).toEqual(before);
  });

  it('a new entry that gained another key since (a resolved caption) is kept', () => {
    const sent = withChannelMedia(body(['tiktok'], [marked()]));
    const tiktok = sent.perPlatform!.tiktok!;
    const stored = pp({
      tiktok: { ...tiktok, overrides: { ...tiktok.overrides, text: 'picked' } },
    });
    expect(withoutResolvedChannelMedia(stored)).toEqual({
      tiktok: {
        inheritsFromBase: true,
        overrides: { text: 'picked' },
        platformSpecific: {},
      },
    });
  });

  it('a map with nothing to undo is returned as is', () => {
    const map = pp({
      x: undefined,
      facebook: { inheritsFromBase: true, overrides: {}, platformSpecific: {} },
    });
    expect(withoutResolvedChannelMedia(map)).toBe(map);
    expect(withoutResolvedChannelMedia(undefined)).toBeUndefined();
  });
});
