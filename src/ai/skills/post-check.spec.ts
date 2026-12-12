import { countLength } from './platform-limits';
import {
  checkChannel,
  isEmptyBody,
  restoreHashtags,
  trimToFit,
} from './post-check';

const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

describe('checkChannel', () => {
  it('strips Markdown and says so', () => {
    const out = checkChannel({
      platform: 'linkedin',
      cap: 3000,
      text: 'Meet **Schedura**: plan once, post everywhere.',
    });
    expect(out.text).toBe('Meet Schedura: plan once, post everywhere.');
    expect(out.issues).toEqual([{ code: 'markdown_removed' }]);
    expect(out.isOverCap).toBe(false);
  });

  it('reports nothing when the text was already plain', () => {
    const out = checkChannel({
      platform: 'linkedin',
      cap: 3000,
      text: 'Plain words, #snake_case kept.',
    });
    expect(out.issues).toEqual([]);
    expect(out.text).toBe('Plain words, #snake_case kept.');
  });

  it('removes hashtags past the cap from the END, with count and limit', () => {
    const out = checkChannel({
      platform: 'instagram',
      cap: 2200,
      text: 'New roast is here.\n\n#coffee #roast #beans #morning #latte #espresso #brew #cafe',
    });
    expect(out.text).toBe(
      'New roast is here.\n\n#coffee #roast #beans #morning #latte',
    );
    expect(out.issues).toEqual([
      { code: 'hashtags_removed', count: 3, limit: 5 },
    ]);
  });

  it('never deletes a hashtag inside a sentence, even past a real cap', () => {
    const text =
      'We love #coffee and #tea and #cake and #bread and #jam and #milk today';
    const out = checkChannel({ platform: 'instagram', cap: 2200, text });
    expect(out.text).toBe(text);
    expect(out.issues).toEqual([]);
  });

  it('removes only from the trailing tag run, as far as the real cap needs', () => {
    const out = checkChannel({
      platform: 'instagram',
      cap: 2200,
      text: 'We love #coffee and #tea. #a #b #c #d #e',
    });
    // 7 in all, cap 5: two go, from the end of the trailing run.
    expect(out.text).toBe('We love #coffee and #tea. #a #b #c');
    expect(out.issues).toEqual([
      { code: 'hashtags_removed', count: 2, limit: 5 },
    ]);
  });

  it.each([
    ['pinterest', 'Easy weeknight pasta. #vegan #pasta'],
    ['twitter', 'Ship it. #a #b #c #d'],
    ['linkedin', 'Lessons. #a #b #c #d #e'],
    ['facebook', 'Hi. #a #b #c'],
    ['bluesky', 'Hi. #a #b #c'],
    ['youtube', 'Watch. #a #b #c #d'],
    ['mastodon', 'Hi. #A #B #C #D #E #F'],
  ])(
    '%s: the hashtag norm is a style rule, so nothing is deleted',
    (platform, text) => {
      const out = checkChannel({ platform, cap: 5000, text });
      expect(out.text).toBe(text);
      expect(codes(out.issues)).not.toContain('hashtags_removed');
    },
  );

  it('Threads keeps one topic tag (a real cap)', () => {
    const out = checkChannel({
      platform: 'threads',
      cap: 500,
      text: 'Honest question for you? #design #ux',
    });
    expect(out.text).toBe('Honest question for you? #design');
  });

  it('measures a YouTube description in UTF-8 bytes, as the publisher does', () => {
    const urdu = 'یہ ہمارا نیا مینو ہے '.repeat(230).trim();
    expect(urdu.length).toBeLessThanOrEqual(5000);
    const out = checkChannel({ platform: 'youtube', cap: 5000, text: urdu });
    expect(out.length).toBe(Buffer.byteLength(urdu, 'utf8'));
    expect(out.isOverCap).toBe(true);
  });

  it('caps a YouTube title by characters (the publisher counts code points)', () => {
    const out = checkChannel({
      platform: 'youtube',
      cap: 5000,
      text: 'ok',
      title: 'نیا مینو '.repeat(20).trim(),
    });
    expect([...out.title!].length).toBeLessThanOrEqual(100);
    expect([...out.title!].length).toBeGreaterThan(80);
  });

  it('keeps a Threads post to 5 links', () => {
    const links = [1, 2, 3, 4, 5, 6, 7].map((n) => `https://a.example/${n}`);
    const out = checkChannel({
      platform: 'threads',
      cap: 500,
      text: `Reading list: ${links.join(' ')}`,
    });
    expect(out.text).toBe(`Reading list: ${links.slice(0, 5).join(' ')}`);
    expect(out.issues).toEqual([{ code: 'links_removed', count: 2, limit: 5 }]);
  });

  it('strips < and > from a YouTube title and description', () => {
    const out = checkChannel({
      platform: 'youtube',
      cap: 5000,
      text: 'Step 1 -> step 2 <fast>',
      title: 'A <b>bold</b> title',
    });
    expect(out.text).toBe('Step 1 - step 2 fast');
    expect(out.title).toBe('A bbold/b title');
    expect(out.issues).toEqual([{ code: 'chars_stripped', count: 7 }]);
  });

  it('caps a title at 100 and says it was trimmed', () => {
    const out = checkChannel({
      platform: 'pinterest',
      cap: 500,
      text: 'A description.',
      title: `${'Word '.repeat(30)}end`,
    });
    expect(out.title!.length).toBeLessThanOrEqual(100);
    expect(out.issues).toEqual([{ code: 'trimmed', limit: 100 }]);
  });

  it('measures length with textLength, not .length: a long URL on X fits', () => {
    const url = `https://example.com/${'a'.repeat(300)}`;
    const out = checkChannel({
      platform: 'twitter',
      cap: 280,
      text: `Read this ${url}`,
    });
    expect(`Read this ${url}`.length).toBeGreaterThan(280);
    expect(out.isOverCap).toBe(false);
    expect(out.length).toBe(33);
  });

  it('flags a post over the cap without trimming it yet (repair comes first)', () => {
    const out = checkChannel({
      platform: 'bluesky',
      cap: 300,
      text: 'word '.repeat(80).trim(),
    });
    expect(out.isOverCap).toBe(true);
    expect(codes(out.issues)).not.toContain('trimmed');
  });
});

describe('trimToFit', () => {
  it('cuts at a sentence boundary', () => {
    const text =
      'First sentence here. Second sentence is a bit longer. Third one ends it.';
    const out = trimToFit('linkedin', text, 55);
    expect(out).toBe('First sentence here. Second sentence is a bit longer.');
  });

  it('never cuts through a URL', () => {
    const url = 'https://shop.example/products/lavender-candle';
    const text = `Our candle is back. Grab it here ${url} before it sells out again this week.`;
    const out = trimToFit('facebook', text, 70);
    expect(out.length).toBeLessThanOrEqual(70);
    // Either the whole URL survives or none of it does.
    const hasPiece = out.includes('https://');
    expect(hasPiece ? out.includes(url) : !out.includes('shop.example')).toBe(
      true,
    );
  });

  it('keeps the hashtag block whole and trims the body before it', () => {
    const body = 'One. Two two. Three three three. Four four four four.';
    const tags = '#alpha #beta #gamma';
    const out = trimToFit('instagram', `${body}\n\n${tags}`, 50);
    expect(out.endsWith(tags)).toBe(true);
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.startsWith('One.')).toBe(true);
  });

  it('counts with the platform rule while trimming (X: each URL is 23)', () => {
    const url = `https://example.com/${'p'.repeat(200)}`;
    const text = `${'Short point. '.repeat(25)}${url}`;
    const out = trimToFit('twitter', text, 280);
    expect(countLength('twitter', out)).toBeLessThanOrEqual(280);
  });

  it('falls back to a word boundary when one sentence is too long', () => {
    const out = trimToFit('bluesky', 'word '.repeat(100).trim(), 50);
    expect(countLength('bluesky', out)).toBeLessThanOrEqual(50);
    expect(out).toMatch(/^word( word)*…$/);
  });

  it('cuts Japanese with no spaces at its own full stop (。), never to nothing', () => {
    const ja = '新しい春のメニューが登場しました。'.repeat(12);
    const out = trimToFit('twitter', ja, 280);
    expect(out.length).toBeGreaterThan(0);
    expect(countLength('twitter', out)).toBeLessThanOrEqual(280);
    expect(out.endsWith('。')).toBe(true);
  });

  it('keeps the Japanese body in front of its tag block', () => {
    const ja = '新しい春のメニューが登場しました。'.repeat(12);
    const out = trimToFit('twitter', `${ja}\n\n#春 #メニュー`, 280);
    expect(out.endsWith('#春 #メニュー')).toBe(true);
    expect(out.startsWith('新しい')).toBe(true);
    expect(countLength('twitter', out)).toBeLessThanOrEqual(280);
  });

  it('cuts Chinese with no sentence end at a word, never to nothing', () => {
    const zh = '我们的新菜单今天上线了，欢迎大家来尝试'.repeat(20);
    const out = trimToFit('bluesky', zh, 300);
    expect(out.length).toBeGreaterThan(100);
    expect(countLength('bluesky', out)).toBeLessThanOrEqual(300);
  });

  it('cuts at an Urdu full stop (۔)', () => {
    const ur = 'یہ ہمارا نیا مینو ہے۔ '.repeat(40).trim();
    const out = trimToFit('bluesky', ur, 100);
    expect(out.endsWith('۔')).toBe(true);
  });

  it('cuts one giant token by graphemes rather than returning nothing', () => {
    const out = trimToFit('bluesky', 'x'.repeat(400), 300);
    expect(countLength('bluesky', out)).toBeLessThanOrEqual(300);
    expect(countLength('bluesky', out)).toBeGreaterThan(250);
  });

  it('never glues the ellipsis onto a URL, and keeps a URL’s trailing "-"', () => {
    const url = 'https://acme.com/spring-menu-';
    const text = `Big news: ${'lorem ipsum dolor sit amet '.repeat(4)}${url} ${'more words here '.repeat(20)}`;
    const out = trimToFit('twitter', text, 180);
    expect(out).not.toMatch(/https:\/\/\S*…/);
    if (out.includes('https://')) expect(out).toContain(url);
  });
});

describe('isEmptyBody', () => {
  it('is true for nothing, or only hashtags and punctuation', () => {
    expect(isEmptyBody('')).toBe(true);
    expect(isEmptyBody('  #春 #メニュー ')).toBe(true);
    expect(isEmptyBody('… #a')).toBe(true);
  });

  it('is false when words remain', () => {
    expect(isEmptyBody('新しい #春')).toBe(false);
    expect(isEmptyBody('Hello')).toBe(false);
  });
});

describe('restoreHashtags', () => {
  it('puts back the tags a rewrite lost, once, at the end', () => {
    expect(restoreHashtags('Hi #Coffee #roast', 'Hello.')).toBe(
      'Hello.\n\n#Coffee #roast',
    );
    expect(restoreHashtags('Hi #coffee #roast', 'Hello. #COFFEE')).toBe(
      'Hello. #COFFEE #roast',
    );
    expect(restoreHashtags('No tags', 'Hello.')).toBe('Hello.');
  });
});
