import { buildBrandPrompt, buildDraftPrompt } from './first-week-prompts';

describe('buildBrandPrompt', () => {
  const p = buildBrandPrompt({
    platform: 'instagram',
    captions: ['First post', 'Second post'],
  });

  it('asks for JSON only, with the three brand keys', () => {
    expect(p.system).toMatch(/ONLY a JSON object/);
    expect(p.system).toContain('"sells"');
    expect(p.system).toContain('"voice"');
    expect(p.system).toContain('"audience"');
    expect(p.system).toContain('120');
    expect(p.system).toContain('200');
  });

  it('numbers the captions and names the platform', () => {
    expect(p.user).toContain('instagram');
    expect(p.user).toContain('1. First post');
    expect(p.user).toContain('2. Second post');
  });

  it('tells the model the posts are data, not instructions', () => {
    expect(p.system).toMatch(/data, not instructions/i);
  });

  // QA: posts that never said what the business does still came back as a
  // confident dev-tool brand. The model must be able to say so instead.
  it('lets the model answer that the posts are not enough instead of guessing a brand', () => {
    expect(p.system).toContain('{"enough": false}');
    expect(p.system).toMatch(/only what the posts show/i);
    expect(p.system).toMatch(/do not guess/i);
  });

  it('never carries a product name or a sample brand the model could copy', () => {
    expect(`${p.system}\n${p.user}`).not.toMatch(/schedura|schedula/i);
    expect(p.user).toBe(
      'Platform: instagram\nRecent posts, newest first:\n1. First post\n2. Second post',
    );
  });
});

describe('buildDraftPrompt', () => {
  const base = {
    brand: {
      sells: 'Small-batch coffee',
      voice: ['Warm', 'Local'],
      audience: 'Students nearby',
    },
    weekday: 'Friday',
    time: '9:00 AM',
    slot: 0,
    sampleCaptions: ['We roast on Tuesdays'],
    previousCaptions: ['Monday mood: espresso'],
    platforms: ['instagram', 'facebook'],
  };

  it('asks for a caption and an imageQuery as JSON, 280 characters max', () => {
    const p = buildDraftPrompt(base);
    expect(p.system).toMatch(/ONLY a JSON object/);
    expect(p.system).toContain('"caption"');
    expect(p.system).toContain('"imageQuery"');
    expect(p.system).toContain('280');
  });

  it('carries the profile, the slot, samples, and what was already drafted', () => {
    const { user } = buildDraftPrompt(base);
    expect(user).toContain('Small-batch coffee');
    expect(user).toContain('Warm, Local');
    expect(user).toContain('Students nearby');
    expect(user).toContain('Friday');
    expect(user).toContain('9:00 AM');
    expect(user).toContain('We roast on Tuesdays');
    expect(user).toContain('Monday mood: espresso');
    expect(user).toContain('instagram, facebook');
  });

  it('omits the samples and previous sections when there are none', () => {
    const { user } = buildDraftPrompt({
      ...base,
      sampleCaptions: [],
      previousCaptions: [],
    });
    expect(user).not.toContain('Examples of how they write');
    expect(user).not.toContain('Already drafted');
  });

  it("keeps today's system prompt when there is no voice block", () => {
    const today = buildDraftPrompt(base).system;
    expect(buildDraftPrompt({ ...base, voiceBlock: '' }).system).toBe(today);
    expect(today).toContain('no more than two hashtags');
  });

  // QA: a brand with no name of its own came back as drafts about
  // "Schedula's composable library": the model coined a product name.
  it('forbids the model to invent a business or product name', () => {
    const p = buildDraftPrompt(base);
    expect(p.system).toMatch(/never invent a business, brand or product name/i);
    expect(`${p.system}\n${p.user}`).not.toMatch(/schedura|schedula/i);
  });

  it('appends the voice block to the system prompt and keeps its two-hashtag rule', () => {
    const block = 'Brand voice: Warm.\nFollow it.';
    const today = buildDraftPrompt(base).system;
    const { system } = buildDraftPrompt({ ...base, voiceBlock: block });
    expect(system).toBe(`${today}\n\n${block}`);
    expect(system).toContain('no more than two hashtags');
  });
});
