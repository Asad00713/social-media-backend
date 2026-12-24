import {
  REQUIREMENT_PLATFORMS,
  createPlatformRequirementsTools,
  formatsOf,
  platformRequirements,
  type PlatformRequirements,
} from './platform-requirements.tools';
import { policyFor } from './tool-policy';
import { PLATFORM_CAPABILITIES } from '../../channels/analytics/platform-capabilities.registry';
import {
  AI_PLATFORM_LIMITS,
  isAiPlatform,
} from '../../ai/skills/platform-limits';
import {
  INSTAGRAM_MAX_HASHTAGS,
  INSTAGRAM_MAX_MENTIONS,
} from '../../posts/publishers/instagram.publisher';
import { THREADS_MAX_MEDIA } from '../../posts/publishers/threads.publisher';
import { MAX_SHORT_DURATION_SEC } from '../../posts/publishers/youtube.publisher';
import { PINTEREST_MAX_DESCRIPTION } from '../../posts/publishers/pinterest.publisher';
import { defaultPostType } from '../../posts/composer/send-prep/post-types';

function ok(platform: string, format?: string): PlatformRequirements {
  const r = platformRequirements(platform, format);
  if (!r.ok) throw new Error(r.message);
  return r;
}

describe('platform_requirements', () => {
  it('is a read: R0, any member', () => {
    const [tool] = createPlatformRequirementsTools();
    expect(tool.name).toBe('platform_requirements');
    expect(policyFor(tool.policy!, {})).toEqual({ access: 'read', risk: 'R0' });
  });

  it('covers exactly the platforms the composer registry models', () => {
    const modelled = Object.entries(PLATFORM_CAPABILITIES)
      .filter(([, caps]) => caps?.composer)
      .map(([p]) => p)
      .sort();
    expect([...REQUIREMENT_PLATFORMS].sort()).toEqual(modelled);
    expect(REQUIREMENT_PLATFORMS).not.toContain('slack');
  });

  // The invariant: every number is the one the app already runs on, read
  // from its own table — never a second hand-typed copy.
  describe.each(REQUIREMENT_PLATFORMS)('%s mirrors the source tables', (p) => {
    const caps = PLATFORM_CAPABILITIES[p]!.composer!;
    const r = ok(p);

    it('caption, title and first comment come from the composer registry', () => {
      if (caps.supportsBody && caps.maxCharsBody > 0) {
        expect(r.caption?.maxLength).toBe(caps.maxCharsBody);
      }
      if (caps.supportsTitle && caps.maxCharsTitle) {
        expect(r.title?.maxLength).toBe(caps.maxCharsTitle);
      } else {
        expect(r.title).toBeUndefined();
      }
      if (caps.supportsFirstComment && caps.maxCharsFirstComment) {
        expect(r.firstComment?.maxLength).toBe(caps.maxCharsFirstComment);
      }
      expect(r.requiredFields).toEqual(caps.requiredFields);
    });

    it('media limits come from the registry (publisher overrides aside)', () => {
      const m = caps.mediaConstraints;
      if (m.videoMaxCount > 0) {
        expect(r.media.video).toMatchObject({
          maxCount: m.videoMaxCount,
          maxSizeMB: m.videoMaxSizeMB,
          maxDurationSec: m.videoMaxDurationSec,
          allowedTypes: m.videoAllowedTypes,
        });
      } else {
        expect(r.media.video).toBeUndefined();
      }
      if (m.imageMaxCount > 0) {
        expect(r.media.image).toMatchObject({
          maxSizeMB: m.imageMaxSizeMB,
          allowedTypes: m.imageAllowedTypes,
        });
      } else {
        expect(r.media.image).toBeUndefined();
      }
    });

    it('hashtag norms come from the AI writing limits', () => {
      if (isAiPlatform(p) && caps.supportsHashtags) {
        expect(r.hashtags?.recommendedMax).toBe(AI_PLATFORM_LIMITS[p].hashtags);
        expect(r.hashtags?.keptMax).toBe(AI_PLATFORM_LIMITS[p].hardHashtags);
      }
    });

    it('the default format is the composer default', () => {
      expect(r.format).toBe(defaultPostType(p));
      expect(r.formats[0]).toBe(r.format);
    });
  });

  it('the publishers win where they enforce a different number', () => {
    const ig = ok('instagram');
    expect(ig.hashtags?.max).toBe(INSTAGRAM_MAX_HASHTAGS);
    expect(ig.mentions?.max).toBe(INSTAGRAM_MAX_MENTIONS);
    const threads = ok('threads');
    expect(threads.media.carouselMaxItems).toBe(THREADS_MAX_MEDIA);
    expect(threads.media.image?.maxCount).toBe(THREADS_MAX_MEDIA);
    expect(ok('pinterest').description?.apiMaxLength).toBe(
      PINTEREST_MAX_DESCRIPTION,
    );
  });

  it('YouTube: the description counts BYTES, and a Short has its own duration', () => {
    const video = ok('youtube');
    expect(video.caption).toMatchObject({ maxLength: 5000, unit: 'bytes' });
    expect(video.caption?.forbiddenCharacters).toEqual(['<', '>']);
    expect(video.media.video?.maxDurationSec).toBe(
      PLATFORM_CAPABILITIES.youtube!.composer!.mediaConstraints
        .videoMaxDurationSec,
    );
    expect(ok('youtube', 'short').media.video?.maxDurationSec).toBe(
      MAX_SHORT_DURATION_SEC,
    );
  });

  it('a short does not leak into the registry (the override copies)', () => {
    ok('youtube', 'short');
    expect(
      PLATFORM_CAPABILITIES.youtube!.composer!.mediaConstraints
        .videoMaxDurationSec,
    ).not.toBe(MAX_SHORT_DURATION_SEC);
    expect(ok('youtube').media.video?.maxDurationSec).not.toBe(
      MAX_SHORT_DURATION_SEC,
    );
  });

  it('formats are the composer pills, saved aliases resolved', () => {
    expect(formatsOf('instagram')).toEqual(['feed', 'reel', 'story']);
    expect(ok('instagram', 'carousel').format).toBe('feed');
    expect(formatsOf('youtube')).toEqual(['video', 'short']);
    expect(formatsOf('twitter')).toEqual(['post', 'thread', 'poll']);
  });

  it('refuses an unknown platform or format, naming what exists', () => {
    const p = platformRequirements('myspace');
    expect(p).toMatchObject({ ok: false });
    expect((p as { message: string }).message).toContain('instagram');
    const f = platformRequirements('instagram', 'hologram');
    expect(f).toMatchObject({ ok: false, formats: ['feed', 'reel', 'story'] });
  });
});
