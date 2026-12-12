import { PLAIN_TEXT_RULE } from '../prompts';
import {
  captionPrompt,
  parseCaptionReply,
  repairPrompt,
  restoreEscapes,
} from './caption-prompt';
import { renderSkill } from './render-skill';
import type { CaptionBrief } from './improver';

const BRIEF: CaptionBrief = {
  language: 'English',
  goal: 'Announce the spring menu',
  audience: '',
  angle: 'Fresh',
  keyPoints: ['Three new dishes'],
  mustInclude: { urls: [], mentions: [], hashtags: [], offer: '' },
  cta: '',
  tone: '',
};

describe('captionPrompt', () => {
  it("states the rules every route states, and the channel's own skill", () => {
    const { system } = captionPrompt({
      platform: 'linkedin',
      accountKind: 'organization',
      instruction: 'post about our spring menu',
    });
    expect(system).toContain(PLAIN_TEXT_RULE);

    expect(system).toMatch(/no statistics, percentages/i);
    expect(system).toMatch(/use that name/i);
    expect(system).toMatch(/hard limits/i);
    expect(system).toContain(
      renderSkill('linkedin', undefined, 'organization'),
    );
  });

  it('puts the raw instruction AND the brief in the user turn, as data', () => {
    const { system, user } = captionPrompt({
      platform: 'instagram',
      instruction: 'post about <our> spring menu',
      brief: BRIEF,
      draft: 'Spring is here',
    });
    expect(user).toContain('<instruction>\npost about ‹our› spring menu');
    expect(user).toContain('<brief>');
    expect(user).toContain('Announce the spring menu');
    expect(user).toContain('<draft>\nSpring is here');
    expect(system).not.toContain('spring menu');
    // Where the two disagree, the person's own words win.
    expect(system).toMatch(/follow the instruction/i);
  });

  it('leaves out the brief and the draft when there are none', () => {
    const { user } = captionPrompt({
      platform: 'threads',
      instruction: 'hello',
      draft: '   ',
    });
    expect(user).not.toContain('<brief>');
    expect(user).not.toContain('<draft>');
  });

  it('asks YouTube and Pinterest for a JSON title and description, the rest for text', () => {
    expect(
      captionPrompt({ platform: 'youtube', instruction: 'x' }).fields,
    ).toBe('title+description');
    expect(
      captionPrompt({ platform: 'pinterest', instruction: 'x' }).system,
    ).toMatch(/"title"/);
    const x = captionPrompt({ platform: 'twitter', instruction: 'x' });
    expect(x.fields).toBe('caption');
    expect(x.system).toMatch(/post text only/i);
  });

  it('appends the brand voice block after the rules', () => {
    const { system } = captionPrompt({
      platform: 'facebook',
      instruction: 'x',
      voice: '## Brand voice\n- Tone: Warm.',
    });
    expect(system.endsWith('## Brand voice\n- Tone: Warm.')).toBe(true);
  });
});

describe('parseCaptionReply', () => {
  it('reads a JSON title and description', () => {
    expect(
      parseCaptionReply(
        '{"title":"Easy Pasta","description":"Dinner in 20."}',
        'title+description',
      ),
    ).toEqual({ title: 'Easy Pasta', text: 'Dinner in 20.' });
  });

  it('takes the whole reply as the description when it is not JSON', () => {
    expect(parseCaptionReply('Just words', 'title+description')).toEqual({
      text: 'Just words',
    });
  });

  it('reads a JSON reply whose strings carry raw line breaks (a fallback model)', () => {
    expect(
      parseCaptionReply(
        '```json\n{"title": "Cold Brew", "description": "Line one.\nLine two."}\n```',
        'title+description',
      ),
    ).toEqual({ title: 'Cold Brew', text: 'Line one.\nLine two.' });
  });

  it('refuses broken JSON rather than publishing its braces as the description', () => {
    expect(
      parseCaptionReply(
        '{"title": "Cold Brew", "description": ',
        'title+description',
      ),
    ).toBeNull();
    expect(
      parseCaptionReply('{"title": "Only a title"}', 'title+description'),
    ).toBeNull();
  });

  it('takes a caption as it is, trimmed', () => {
    expect(parseCaptionReply('  Hello  ', 'caption')).toEqual({
      text: 'Hello',
    });
  });
});

describe('repairPrompt', () => {
  it('asks for a shorter version that keeps every URL, mention and hashtag', () => {
    const { system, user } = repairPrompt({
      platform: 'bluesky',
      cap: 300,
      text: 'too long',
    });
    expect(system).toContain('270');
    expect(system).toMatch(/keep every url, @mention and hashtag/i);
    expect(system).toContain(PLAIN_TEXT_RULE);
    expect(user).toBe('<post>\ntoo long\n</post>');
  });
});

describe('restoreEscapes', () => {
  it('puts back the < and > that asData escaped', () => {
    expect(restoreEscapes('I ‹3 this -› go', 'I <3 this -> go!')).toBe(
      'I <3 this -> go',
    );
  });

  it('keeps look-alikes the person really typed', () => {
    expect(restoreEscapes('a ‹b›', 'a ‹b›')).toBe('a ‹b›');
  });
});
