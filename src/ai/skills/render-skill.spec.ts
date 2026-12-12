import { AI_PLATFORM_LIMITS, AI_WRITE_PLATFORMS } from './platform-limits';
import { PLATFORM_SKILLS, skillFor } from './platforms';
import { renderSkill } from './render-skill';
import { PRECEDENCE_RULE, hashtagRule } from './precedence';

const NAMES: Record<string, string> = {
  twitter: 'X (Twitter)',
  linkedin: 'LinkedIn',
  facebook: 'Facebook',
  instagram: 'Instagram',
  threads: 'Threads',
  pinterest: 'Pinterest',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
};

describe('platform skills', () => {
  it('has one skill per AI platform', () => {
    expect(Object.keys(PLATFORM_SKILLS).sort()).toEqual(
      [...AI_WRITE_PLATFORMS].sort(),
    );
  });

  it.each([...AI_WRITE_PLATFORMS])(
    '%s: no skill (or override) asks for more hashtags than the hard cap',
    (platform) => {
      const skill = PLATFORM_SKILLS[platform];
      const cap = AI_PLATFORM_LIMITS[platform].hashtags;
      const all = [
        skill,
        ...Object.values(skill.surfaces ?? {}),
        ...Object.values(skill.accountKinds ?? {}),
      ];
      for (const rules of all) {
        if (rules.hashtags) expect(rules.hashtags.max).toBeLessThanOrEqual(cap);
      }
    },
  );

  it.each([...AI_WRITE_PLATFORMS])(
    '%s renders a compact block naming the platform and its hard limits',
    (platform) => {
      const block = renderSkill(platform);
      expect(block).toContain(NAMES[platform]);
      expect(block).toContain(String(AI_PLATFORM_LIMITS[platform].body));
      // Compact: roughly 250-400 tokens, so well under ~2,400 characters.
      expect(block.length).toBeLessThan(2400);
      // A block never mentions another platform by name (fit tells them apart).
      for (const [other, name] of Object.entries(NAMES)) {
        if (other !== platform) expect(block).not.toContain(name);
      }
    },
  );

  it('Instagram feed and Reels get different length guidance', () => {
    const feed = renderSkill('instagram', 'feed');
    const reel = renderSkill('instagram', 'reel');
    expect(feed).not.toBe(reel);
    expect(reel).toMatch(/Reel/);
    expect(reel).toContain('50');
  });

  it('LinkedIn writes in the first person for a person and as "we" for a page', () => {
    expect(renderSkill('linkedin', undefined, 'person')).toMatch(
      /first person/i,
    );
    expect(renderSkill('linkedin', undefined, 'organization')).toMatch(/"we"/);
  });

  it('YouTube asks for a title and forbids < and >; a Short is shorter', () => {
    const video = renderSkill('youtube');
    expect(video).toMatch(/title/i);
    expect(video).toContain('<');
    expect(video).toContain('100');
    expect(renderSkill('youtube', 'short')).toMatch(/Short/);
  });

  it('Pinterest says no hashtags and a description of at most 500', () => {
    const block = renderSkill('pinterest');
    expect(block).toContain('500');
    expect(block).toMatch(/no hashtags/i);
  });

  it('Mastodon asks for CamelCase hashtags', () => {
    expect(renderSkill('mastodon')).toMatch(/CamelCase/);
  });

  it("states the channel's own limit when the client gives a lower one", () => {
    expect(
      renderSkill('mastodon', undefined, undefined, { maxChars: 450 }),
    ).toContain('450');
  });

  it('skillFor merges a surface override over the base rules', () => {
    const base = skillFor('tiktok');
    const photo = skillFor('tiktok', 'photo');
    expect(photo.lengthBand).not.toEqual(base.lengthBand);
    expect(photo.tone).toEqual(base.tone);
  });
});

describe('precedence', () => {
  it('names the order: hard limits, then the ask, then the voice, then the norms', () => {
    const order = ['hard limit', 'instruction', 'brand voice', 'norm'].map(
      (w) => PRECEDENCE_RULE.toLowerCase().indexOf(w),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('a voice that wants many hashtags still gets at most 5 on Instagram', () => {
    const rule = hashtagRule('instagram', undefined, 'many');
    expect(rule).toContain('5');
    expect(rule).not.toMatch(/\b8\b/);
    expect(rule).toMatch(/never more than 5/i);
  });

  it('a voice with no hashtags gets none, unless the instruction asks (then within the cap)', () => {
    const rule = hashtagRule('linkedin', undefined, 'none');
    expect(rule).toMatch(/none/i);
    expect(rule).toContain('3');
  });

  it('Pinterest gets no hashtags whatever the voice says', () => {
    expect(hashtagRule('pinterest', undefined, 'many')).toMatch(/no hashtags/i);
  });

  it('renderSkill carries the voice-aware hashtag rule', () => {
    expect(
      renderSkill('instagram', undefined, undefined, { voiceHashtags: 'many' }),
    ).toMatch(/never more than 5/i);
  });
});

describe('limits the prompt states', () => {
  it('YouTube says bytes and gives a safe character target for other scripts', () => {
    const block = renderSkill('youtube');
    expect(block).toMatch(/bytes/i);
    expect(block).toMatch(/Arabic|Urdu/);
  });

  it('a soft hashtag norm is not called a hard limit', () => {
    expect(hashtagRule('twitter')).not.toMatch(/hard limit/i);
    expect(hashtagRule('instagram')).toMatch(/hard limit/i);
  });
});
