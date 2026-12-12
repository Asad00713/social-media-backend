import {
  IMPROVER_TIMEOUT_MS,
  groundBrief,
  improveInstruction,
  shouldImprove,
  type CaptionBrief,
  type BriefLlm,
  type LlmReply,
} from './improver';

const BRIEF: CaptionBrief = {
  language: 'English',
  goal: 'Announce the spring menu',
  audience: 'Regulars',
  angle: 'Seasonal and fresh',
  keyPoints: [
    'New spring menu from Friday',
    'Early adopters report a 30% lift',
  ],
  mustInclude: {
    urls: ['https://cafe.example/menu', 'https://made-up.example'],
    mentions: ['@cafe', '@ghost'],
    hashtags: ['#spring', '#viral'],
    offer: '20% off this weekend',
  },
  cta: 'Book a table',
  tone: 'Warm',
};

describe('shouldImprove', () => {
  it('never runs when the person turned it off', () => {
    expect(
      shouldImprove({ instruction: 'post', channelCount: 3, improve: 'off' }),
    ).toBe(false);
  });

  it('always runs for a multi-channel write on auto', () => {
    const long = 'A detailed request. '.repeat(20);
    expect(
      shouldImprove({ instruction: long, channelCount: 2, improve: 'auto' }),
    ).toBe(true);
  });

  it('runs for a short, unstructured single-channel ask', () => {
    expect(
      shouldImprove({
        instruction: 'post about our spring menu',
        channelCount: 1,
        improve: 'auto',
      }),
    ).toBe(true);
  });

  it('is skipped for a detailed single-channel ask', () => {
    const detailed =
      'Write a LinkedIn post announcing our spring menu. Mention the three new dishes, the Friday launch, the 20% weekend offer and end with a question asking which dish people want to try first.';
    expect(
      shouldImprove({
        instruction: detailed,
        channelCount: 1,
        improve: 'auto',
      }),
    ).toBe(false);
  });

  it('is skipped for a structured single-channel ask, however short', () => {
    expect(
      shouldImprove({
        instruction: 'Spring menu:\n- 3 dishes\n- Friday',
        channelCount: 1,
        improve: 'auto',
      }),
    ).toBe(false);
  });
});

describe('groundBrief', () => {
  const sources = [
    'Post about our spring menu from Friday, 20% off this weekend. Link https://cafe.example/menu tag @cafe #spring',
  ];

  it('drops every URL, number, @mention and #tag the sources do not contain', () => {
    const out = groundBrief(BRIEF, sources)!;
    expect(out.mustInclude.urls).toEqual(['https://cafe.example/menu']);
    expect(out.mustInclude.mentions).toEqual(['@cafe']);
    expect(out.mustInclude.hashtags).toEqual(['#spring']);
    expect(out.mustInclude.offer).toBe('20% off this weekend');
    // The invented "30% lift" goes with its whole key point.
    expect(out.keyPoints).toEqual(['New spring menu from Friday']);
  });

  it('drops an offer whose number is invented', () => {
    const out = groundBrief(
      { ...BRIEF, mustInclude: { ...BRIEF.mustInclude, offer: '50% off' } },
      sources,
    )!;
    expect(out.mustInclude.offer).toBe('');
  });

  it('keeps structure and angle (no facts in them) untouched', () => {
    const out = groundBrief(BRIEF, sources)!;
    expect(out.angle).toBe('Seasonal and fresh');
    expect(out.cta).toBe('Book a table');
  });

  it('drops a key point or offer that names things nobody mentioned', () => {
    const out = groundBrief(
      {
        ...BRIEF,
        keyPoints: [
          'Fresh strawberries in every dish',
          'The spring menu starts Friday',
          'Three new dishes',
        ],
        mustInclude: {
          ...BRIEF.mustInclude,
          offer: 'Free dessert with every order',
        },
      },
      ['post about our spring menu, it starts friday'],
    )!;
    expect(out.keyPoints).toEqual(['The spring menu starts Friday']);
    expect(out.mustInclude.offer).toBe('');
  });

  it('matches word forms and other scripts (menus ~ menu, 春のメニュー)', () => {
    const out = groundBrief(
      {
        ...BRIEF,
        keyPoints: ['New menus for spring', '春のメニュー'],
        mustInclude: { ...BRIEF.mustInclude, offer: '' },
      },
      ['our spring menu', '春のメニューが登場'],
    )!;
    expect(out.keyPoints).toEqual(['New menus for spring', '春のメニュー']);
  });

  it('lets structure fields (angle, cta, tone) stay without overlap', () => {
    const out = groundBrief(
      {
        ...BRIEF,
        angle: 'Playful and seasonal',
        cta: 'Ask which dish they want first',
      },
      ['post about our spring menu'],
    )!;
    expect(out.angle).toBe('Playful and seasonal');
    expect(out.cta).toBe('Ask which dish they want first');
  });

  it('returns null for something that is not a brief', () => {
    expect(groundBrief({ nope: true }, sources)).toBeNull();
    expect(groundBrief(null, sources)).toBeNull();
  });
});

describe('improveInstruction', () => {
  const input = { instruction: 'post about our spring menu', draft: '' };

  it('returns the grounded brief and the tokens it used', async () => {
    const llm = jest
      .fn<Promise<LlmReply>, Parameters<BriefLlm>>()
      .mockResolvedValue({
        text: JSON.stringify(BRIEF),
        inputTokens: 600,
        outputTokens: 200,
      });
    const out = await improveInstruction(llm, input);
    expect(out.brief?.goal).toBe('Announce the spring menu');
    expect(out.brief?.mustInclude.urls).toEqual([]);
    expect(out.inputTokens).toBe(600);
    expect(out.outputTokens).toBe(200);
    const [system, user, opts] = llm.mock.calls[0];
    expect(system).toMatch(/never add facts/i);
    expect(user).toContain('<instruction>');
    expect(opts.timeoutMs).toBe(IMPROVER_TIMEOUT_MS);
  });

  it('falls back to no brief when the model errors', async () => {
    const llm = jest.fn().mockRejectedValue(new Error('overloaded'));
    await expect(improveInstruction(llm, input)).resolves.toEqual({
      brief: null,
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it('falls back to no brief on a timeout, without waiting for the model', async () => {
    jest.useFakeTimers();
    const llm = jest.fn((): Promise<LlmReply> => new Promise(() => undefined));
    const pending = improveInstruction(llm, input, 2500);
    jest.advanceTimersByTime(2500);
    await expect(pending).resolves.toEqual({
      brief: null,
      inputTokens: 0,
      outputTokens: 0,
    });
    jest.useRealTimers();
  });

  it('falls back to no brief when the reply is not JSON', async () => {
    const llm = jest.fn().mockResolvedValue({
      text: 'Sure! Here is a brief',
      inputTokens: 1,
      outputTokens: 1,
    });
    const out = await improveInstruction(llm, input);
    expect(out.brief).toBeNull();
  });
});
