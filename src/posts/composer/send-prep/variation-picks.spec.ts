// Ported from socialmedia-frontend
// src/features/composer-v2/lib/variation-picks.test.ts at 919a8f5e; keep in
// sync. The `resolveVariationAt` vectors live in
// `posts/lib/rotating-variations.spec.ts`; `rotatingVariationCount` is not
// ported (it counts for a UI label and sends nothing).

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';
import type { RecurrenceRule } from '../../lib/recurrence';
import { resolveVariationAt } from '../../lib/rotating-variations';
import type { PlatformOverrides } from '../types/draft.types';
import {
  resolvedChannelCaption,
  variationIndexFor,
  variationSourcesFor,
  withResolvedVariations,
  withVariationPick,
  withVariationSources,
} from './variation-picks';

/** Figma 10a's caption: three wordings by two — six variations. */
const CAPTION =
  'Iced Spanish latte is {back|here again|on the bar}. {Try it|Grab one} this weekend.';

/** Any platform's entry, typed loosely as the composer's map is. */
function pp(map: Record<string, unknown>): PlatformOverrides {
  return map as PlatformOverrides;
}

function body(
  platforms: SupportedPlatform[],
  perPlatform: PlatformOverrides = {},
  text = CAPTION,
) {
  return {
    draftId: 'd1',
    base: { text, mediaItems: [], hashtags: [], mentions: [] },
    perPlatform,
    channels: platforms.map((platform) => ({
      channelId: `ch-${platform}`,
      platform,
    })),
  };
}

/** A channel's sent entry, read loosely. */
function entry(
  sent: { perPlatform?: PlatformOverrides },
  platform: SupportedPlatform,
) {
  return (
    sent.perPlatform as Record<
      string,
      | {
          inheritsFromBase: boolean;
          overrides: { text?: string; mediaItems?: unknown[] };
          platformSpecific: Record<string, unknown>;
        }
      | undefined
    >
  )[platform];
}

describe('variationIndexFor', () => {
  it('deals each channel its place on the post', () => {
    const b = body(['instagram', 'facebook', 'linkedin']);
    expect(variationIndexFor(b, 'instagram')).toBe(0);
    expect(variationIndexFor(b, 'facebook')).toBe(1);
    expect(variationIndexFor(b, 'linkedin')).toBe(2);
  });

  it('counts two channels of one platform once', () => {
    const b = body(['instagram', 'instagram', 'facebook']);
    expect(variationIndexFor(b, 'facebook')).toBe(1);
  });

  it('uses a channel’s own pick', () => {
    const b = body(
      ['instagram', 'facebook'],
      withVariationPick({}, 'facebook', 4),
    );
    expect(variationIndexFor(b, 'facebook')).toBe(4);
  });

  it.each([[-1], [1.5], [Number.NaN]])('ignores a pick of %s', (pick) => {
    const b = body(
      ['instagram', 'facebook'],
      pp({
        facebook: {
          inheritsFromBase: true,
          overrides: {},
          platformSpecific: {},
          variationPick: pick,
        },
      }),
    );
    expect(variationIndexFor(b, 'facebook')).toBe(1);
  });
});

describe('withResolvedVariations — what is sent', () => {
  it('sends each channel its own wording', () => {
    const sent = withResolvedVariations(
      body(['instagram', 'facebook', 'twitter']),
    );
    expect(entry(sent, 'instagram')?.overrides.text).toBe(
      resolveVariationAt(CAPTION, 0),
    );
    expect(entry(sent, 'facebook')?.overrides.text).toBe(
      resolveVariationAt(CAPTION, 1),
    );
    expect(entry(sent, 'twitter')?.overrides.text).toBe(
      resolveVariationAt(CAPTION, 2),
    );
  });

  it('sends a picked wording', () => {
    const sent = withResolvedVariations(
      body(['instagram', 'facebook'], withVariationPick({}, 'instagram', 5)),
    );
    expect(entry(sent, 'instagram')?.overrides.text).toBe(
      resolveVariationAt(CAPTION, 5),
    );
  });

  it('never sends a brace', () => {
    const sent = withResolvedVariations(body(['instagram', 'facebook']));
    for (const p of ['instagram', 'facebook'] as const) {
      expect(entry(sent, p)?.overrides.text).not.toMatch(/[{}|]/);
    }
  });

  it('resolves a channel’s own caption, not the shared one', () => {
    const sent = withResolvedVariations(
      body(
        ['instagram'],
        pp({
          instagram: {
            inheritsFromBase: false,
            overrides: { text: 'Mine is {x|y}', mediaItems: [] },
            platformSpecific: { firstComment: 'hi' },
          },
        }),
      ),
    );
    const ig = entry(sent, 'instagram');
    expect(ig?.overrides.text).toBe('Mine is x');
    // Everything else on the channel is kept as it was.
    expect(ig?.inheritsFromBase).toBe(false);
    expect(ig?.overrides.mediaItems).toEqual([]);
    expect(ig?.platformSpecific).toEqual({ firstComment: 'hi' });
  });

  it('does not split a following channel from the shared draft', () => {
    const sent = withResolvedVariations(body(['instagram']));
    expect(entry(sent, 'instagram')?.inheritsFromBase).toBe(true);
  });

  it('leaves the shared caption as written (the publishers read overrides.text)', () => {
    const sent = withResolvedVariations(body(['instagram', 'facebook']));
    expect(sent.base.text).toBe(CAPTION);
  });

  it('resolves a thread’s posts with the channel’s wording', () => {
    const sent = withResolvedVariations(
      body(
        ['instagram', 'twitter'],
        pp({
          twitter: {
            inheritsFromBase: true,
            overrides: {},
            platformSpecific: {
              thread: [
                { id: 't1', text: 'One {a|b}' },
                { id: 't2', text: 'Two {c|d}' },
              ],
            },
          },
        }),
        'No groups here',
      ),
    );
    const thread = entry(sent, 'twitter')?.platformSpecific.thread as Array<{
      id: string;
      text: string;
    }>;
    expect(thread.map((p) => p.text)).toEqual(['One b', 'Two d']);
    expect(thread[0].id).toBe('t1');
  });

  it('leaves a body without groups exactly as it was', () => {
    const b = body(['instagram', 'facebook'], {}, 'Iced latte is back');
    expect(withResolvedVariations(b)).toBe(b);
  });

  it('leaves `{hello}` (no bar) alone — it is not a variation', () => {
    const b = body(['instagram'], {}, 'Say {hello} to us');
    expect(withResolvedVariations(b)).toBe(b);
  });

  it('does not touch a platform the post no longer goes to', () => {
    const sent = withResolvedVariations(
      body(
        ['instagram'],
        pp({
          linkedin: {
            inheritsFromBase: false,
            overrides: { text: 'Old {a|b}' },
            platformSpecific: {},
          },
        }),
      ),
    );
    expect(entry(sent, 'linkedin')?.overrides.text).toBe('Old {a|b}');
  });

  it('does not change the draft it was given', () => {
    const b = body(['instagram']);
    withResolvedVariations(b);
    expect(b.perPlatform).toEqual({});
  });
});

describe('resolvedChannelCaption — what is previewed and counted', () => {
  it('is exactly what is sent', () => {
    const b = body(
      ['instagram', 'facebook'],
      withVariationPick({}, 'facebook', 3),
    );
    const sent = withResolvedVariations(b);
    for (const p of ['instagram', 'facebook'] as const) {
      expect(resolvedChannelCaption(b, p)).toBe(entry(sent, p)?.overrides.text);
    }
  });
});

describe('withVariationPick', () => {
  it('sets a pick without making the channel its own edit', () => {
    const next = withVariationPick({}, 'facebook', 2);
    expect(next.facebook).toEqual({
      inheritsFromBase: true,
      overrides: {},
      platformSpecific: {},
      variationPick: 2,
    });
  });

  it('clears a pick back to the rotation', () => {
    const next = withVariationPick(
      withVariationPick({}, 'facebook', 2),
      'facebook',
      null,
    );
    expect('variationPick' in (next.facebook ?? {})).toBe(false);
  });

  it('keeps the channel’s own edits', () => {
    const next = withVariationPick(
      pp({
        facebook: {
          inheritsFromBase: false,
          overrides: { text: 'Mine {a|b}' },
          platformSpecific: {},
        },
      }),
      'facebook',
      1,
    );
    expect(next.facebook?.inheritsFromBase).toBe(false);
    expect(next.facebook?.overrides.text).toBe('Mine {a|b}');
  });
});

describe('variationSourcesFor — what a rotating repeat keeps', () => {
  it('each channel’s caption with its groups, starting from its place', () => {
    expect(variationSourcesFor(body(['instagram', 'facebook']))).toEqual({
      instagram: { text: CAPTION, index: 0 },
      facebook: { text: CAPTION, index: 1 },
    });
  });

  it('leaves out a picked channel — its pick holds on every post', () => {
    expect(
      variationSourcesFor(
        body(['instagram', 'facebook'], withVariationPick({}, 'instagram', 3)),
      ),
    ).toEqual({ facebook: { text: CAPTION, index: 1 } });
  });

  it('a channel’s own caption, not the shared one', () => {
    expect(
      variationSourcesFor(
        body(
          ['instagram'],
          pp({
            instagram: {
              inheritsFromBase: false,
              overrides: { text: 'Mine is {x|y}' },
              platformSpecific: {},
            },
          }),
        ),
      ),
    ).toEqual({ instagram: { text: 'Mine is {x|y}', index: 0 } });
  });

  it('carries a thread’s posts with their groups', () => {
    const sources = variationSourcesFor(
      body(
        ['twitter'],
        pp({
          twitter: {
            inheritsFromBase: false,
            overrides: { text: 'one {a|b}' },
            platformSpecific: {
              thread: [{ text: 'one {a|b}' }, { text: 'two {c|d}' }],
            },
          },
        }),
      ),
    );
    expect(sources).toEqual({
      twitter: {
        text: 'one {a|b}',
        thread: ['one {a|b}', 'two {c|d}'],
        index: 0,
      },
    });
  });

  it('is undefined when nothing has a group', () => {
    expect(
      variationSourcesFor(body(['instagram'], {}, 'Plain caption')),
    ).toBeUndefined();
  });
});

describe('withVariationSources', () => {
  const RULE: RecurrenceRule = {
    freq: 'weekly',
    interval: 1,
    ends: { type: 'never' },
  };

  it('adds the sources only when the repeat rotates', () => {
    const plain = { ...body(['instagram']), recurrence: RULE };
    expect(withVariationSources(plain)).toBe(plain);
    const rotating = {
      ...plain,
      recurrence: { ...RULE, rotateVariations: true as const },
    };
    expect(withVariationSources(rotating).variationSources).toEqual({
      instagram: { text: CAPTION, index: 0 },
    });
  });

  it('reads the braces before they are resolved', () => {
    const sent = withResolvedVariations(
      withVariationSources({
        ...body(['instagram', 'facebook']),
        recurrence: { ...RULE, rotateVariations: true as const },
      }),
    );
    expect(entry(sent, 'facebook')?.overrides.text).toBe(
      resolveVariationAt(CAPTION, 1),
    );
    expect(sent.variationSources?.facebook).toEqual({
      text: CAPTION,
      index: 1,
    });
  });

  it('sends nothing new when a rotating repeat has nothing to rotate', () => {
    const b = {
      ...body(['instagram'], {}, 'Plain'),
      recurrence: { ...RULE, rotateVariations: true as const },
    };
    expect(withVariationSources(b)).toBe(b);
  });
});
