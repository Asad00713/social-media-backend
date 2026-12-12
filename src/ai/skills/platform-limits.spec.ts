import {
  AI_PLATFORM_LIMITS,
  AI_WRITE_PLATFORMS,
  countLength,
  effectiveCap,
  isAiPlatform,
  limitsFor,
} from './platform-limits';

describe('AI platform limits', () => {
  it('covers exactly the ten AI platforms, and Google Business is not one', () => {
    expect([...AI_WRITE_PLATFORMS].sort()).toEqual(
      [
        'bluesky',
        'facebook',
        'instagram',
        'linkedin',
        'mastodon',
        'pinterest',
        'threads',
        'tiktok',
        'twitter',
        'youtube',
      ].sort(),
    );
    expect(Object.keys(AI_PLATFORM_LIMITS).sort()).toEqual(
      [...AI_WRITE_PLATFORMS].sort(),
    );
    expect(isAiPlatform('google_business')).toBe(false);
    expect(isAiPlatform('instagram')).toBe(true);
  });

  it.each([
    ['instagram', 5],
    ['tiktok', 5],
    ['twitter', 2],
    ['threads', 1],
    ['linkedin', 3],
    ['facebook', 2],
    ['bluesky', 2],
    ['mastodon', 5],
    ['youtube', 3],
    ['pinterest', 0],
  ] as const)('%s allows at most %d hashtags', (platform, cap) => {
    expect(AI_PLATFORM_LIMITS[platform].hashtags).toBe(cap);
  });

  it('pins the body caps, the titles, the Threads link cap and the YouTube forbidden characters', () => {
    expect(AI_PLATFORM_LIMITS.twitter.body).toBe(280);
    expect(AI_PLATFORM_LIMITS.threads.body).toBe(500);
    expect(AI_PLATFORM_LIMITS.threads.links).toBe(5);
    expect(AI_PLATFORM_LIMITS.bluesky.body).toBe(300);
    expect(AI_PLATFORM_LIMITS.instagram.body).toBe(2200);
    expect(AI_PLATFORM_LIMITS.linkedin.body).toBe(3000);
    expect(AI_PLATFORM_LIMITS.pinterest.body).toBe(500);
    expect(AI_PLATFORM_LIMITS.pinterest.title).toBe(100);
    expect(AI_PLATFORM_LIMITS.youtube.body).toBe(5000);
    expect(AI_PLATFORM_LIMITS.youtube.title).toBe(100);
    expect(AI_PLATFORM_LIMITS.youtube.forbiddenChars).toEqual(['<', '>']);
  });

  it('a TikTok photo post takes a longer caption than a video', () => {
    expect(limitsFor('tiktok').body).toBe(2200);
    expect(limitsFor('tiktok', 'photo').body).toBe(4000);
  });

  it("uses the client's limit when it is lower, and never goes past what the platform takes", () => {
    expect(effectiveCap('twitter')).toBe(280);
    expect(effectiveCap('mastodon', undefined, 5000)).toBe(5000);
    expect(effectiveCap('linkedin', undefined, 1000)).toBe(1000);
    expect(effectiveCap('linkedin', undefined, 63206)).toBe(3000);
    // Pinterest's AI target stays 500 even when the client says 800 (API max).
    expect(effectiveCap('pinterest', undefined, 800)).toBe(500);
    expect(effectiveCap('tiktok', 'photo', 100_000)).toBe(4000);
  });

  it('counts the way the platform does, not with .length (a URL on X is 23)', () => {
    const url = `https://example.com/${'a'.repeat(80)}`;
    expect(url.length).toBeGreaterThan(23);
    expect(countLength('twitter', url)).toBe(23);
    expect(countLength('mastodon', url)).toBe(23);
    expect(countLength('linkedin', url)).toBe(url.length);
  });
});

describe('hard vs soft hashtag caps', () => {
  it('only Instagram, TikTok and Threads have a cap the platform enforces', () => {
    const hard = Object.fromEntries(
      Object.entries(AI_PLATFORM_LIMITS)
        .filter(([, l]) => l.hardHashtags !== undefined)
        .map(([p, l]) => [p, l.hardHashtags]),
    );
    expect(hard).toEqual({ instagram: 5, tiktok: 5, threads: 1 });
  });
});

describe('YouTube counts bytes', () => {
  it('a YouTube description is measured in UTF-8 bytes, as the publisher does', () => {
    expect(countLength('youtube', 'abc')).toBe(3);
    expect(countLength('youtube', 'یہ')).toBe(4);
    expect(countLength('youtube', '😀')).toBe(4);
    expect(AI_PLATFORM_LIMITS.youtube.unit).toBe('bytes');
  });
});
