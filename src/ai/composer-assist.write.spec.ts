/* eslint-disable @typescript-eslint/require-await -- mocks are async to match the real signatures */
import { PLAIN_TEXT_RULE } from './prompts';
import { BadGatewayException, HttpException } from '@nestjs/common';
import {
  ComposerAssistService,
  WRITER_TIMEOUT_MS,
} from './composer-assist.service';
import {
  EMPTY_PROMPT_SOURCE,
  type BrandVoicePromptSource,
} from '../brand-voice/brand-voice.service';
import { DEFAULT_BRAND_VOICE_FIELDS } from '../brand-voice/brand-voice.types';
import {
  CAPTION_WRITER_FALLBACKS,
  CAPTION_WRITER_MODEL,
  CLAUDE_FAST_MODEL,
} from './claude-text.service';
import { BRIEF_SCHEMA } from './skills/improver';
import { renderSkill } from './skills/render-skill';

/** Writer calls carry the writer's deadline; improver and repair calls don't. */
const isWriter = (o: { timeoutMs?: number }) =>
  o.timeoutMs === WRITER_TIMEOUT_MS;
import { perChannelCost } from './services/ai-token.service';

const WS = 'ws-1';
const USER = 'user-1';

interface CallOpts {
  model?: string;
  jsonSchema?: unknown;
  fallbackModels?: string[];
  timeoutMs?: number;
}
type Reply = (system: string, user: string, o: CallOpts) => Promise<string>;

/** Every model call is a mock: no test here reaches a live model. */
function build(
  opts: {
    reply?: Reply;
    source?: BrandVoicePromptSource;
    claudeReady?: boolean;
  } = {},
) {
  const reply = jest.fn<ReturnType<Reply>, Parameters<Reply>>(
    opts.reply ?? (async () => 'A plain post.'),
  );
  const claude = {
    isReady: jest.fn().mockReturnValue(opts.claudeReady ?? true),
    generate: jest.fn(
      async (system: string, user: string, o: CallOpts = {}) => ({
        text: await reply(system, user, o),
        inputTokens: 100,
        outputTokens: 20,
        model: o.model ?? CLAUDE_FAST_MODEL,
      }),
    ),
  };
  const aiText = { complete: jest.fn().mockResolvedValue('Fallback post.') };
  const aiTokens = {
    executeWithTokens: jest.fn(
      async (
        _ws: string,
        _u: string,
        _op: string,
        _p: unknown,
        _s: string,
        fn: () => Promise<{ result: unknown }>,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- typed so calls[0][6] reads
        _o?: unknown,
      ) => {
        const out = await fn();
        return { result: out.result, usage: { tokensDeducted: 1 }, out };
      },
    ),
  };
  const brandVoice = {
    loadPromptSource: jest.fn(() =>
      Promise.resolve(opts.source ?? { ...EMPTY_PROMPT_SOURCE }),
    ),
  };
  const svc = new ComposerAssistService(
    claude as any,
    aiText as any,
    aiTokens as any,
    {} as any,
    brandVoice as any,
  );
  /** What the meter was handed: the operation's own report. */
  const metered = async () =>
    (
      (await aiTokens.executeWithTokens.mock.results[0].value) as {
        out: Record<string, unknown>;
      }
    ).out;
  const writerCalls = () =>
    reply.mock.calls.filter(([, , o]) => isWriter(o));
  const fastCalls = () =>
    reply.mock.calls.filter(
      ([, , o]) => o.model === CLAUDE_FAST_MODEL && !isWriter(o),
    );
  return {
    svc,
    claude,
    reply,
    aiText,
    aiTokens,
    metered,
    writerCalls,
    fastCalls,
  };
}

const CHANNELS = [
  { key: 'a', platform: 'instagram' as const },
  {
    key: 'b',
    platform: 'linkedin' as const,
    accountKind: 'organization' as const,
  },
  { key: 'c', platform: 'twitter' as const },
];

describe('ComposerAssistService.writeChannels', () => {
  it('writes each channel with its own skill, on the writer model with fallbacks, in order', async () => {
    const t = build({
      reply: async (system, _u, o) =>
        o.jsonSchema === BRIEF_SCHEMA
          ? '{}'
          : system.includes('## LinkedIn')
            ? 'For LinkedIn.'
            : system.includes('## Instagram')
              ? 'For Instagram.'
              : 'For X.',
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'post about our spring menu',
      channels: CHANNELS,
      improve: 'off',
    });
    expect(out.variations).toEqual([
      {
        key: 'a',
        platform: 'instagram',
        status: 'ok',
        text: 'For Instagram.',
        issues: [],
      },
      {
        key: 'b',
        platform: 'linkedin',
        status: 'ok',
        text: 'For LinkedIn.',
        issues: [],
      },
      {
        key: 'c',
        platform: 'twitter',
        status: 'ok',
        text: 'For X.',
        issues: [],
      },
    ]);
    const calls = t.writerCalls();
    expect(calls).toHaveLength(3);
    for (const [, , o] of calls) {
      expect(o.fallbackModels).toEqual(CAPTION_WRITER_FALLBACKS);
      expect(o.model).toBe(CAPTION_WRITER_MODEL);
    }
    const linkedin = calls.find(([s]) => s.includes('## LinkedIn'))![0];
    expect(linkedin).toContain(
      renderSkill('linkedin', undefined, 'organization'),
    );
    expect(linkedin).toContain(PLAIN_TEXT_RULE);
  });

  it('meters ONE write_channels unit: checks for every channel, logs no platform list', async () => {
    const t = build();
    await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: CHANNELS,
      improve: 'off',
    });
    expect(t.aiTokens.executeWithTokens).toHaveBeenCalledTimes(1);
    const call = t.aiTokens.executeWithTokens.mock.calls[0];
    expect(call[2]).toBe('write_channels');
    expect(call[3]).toBeUndefined();
    expect(call[6]).toEqual({
      tokensRequired: perChannelCost('write_channels', 3),
    });
    expect((await t.metered()).tokensUsed).toBe(
      perChannelCost('write_channels', 3),
    );
  });

  it('partial success: the failed channel has no text and is not charged', async () => {
    const t = build({
      reply: async (system) => {
        if (system.includes('## LinkedIn')) throw new Error('overloaded');
        return 'Fine.';
      },
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: CHANNELS,
      improve: 'off',
    });
    expect(out.variations[1]).toEqual({
      key: 'b',
      platform: 'linkedin',
      status: 'failed',
      issues: [],
    });
    expect(out.variations.filter((v) => v.status === 'ok')).toHaveLength(2);
    expect((await t.metered()).tokensUsed).toBe(
      perChannelCost('write_channels', 2),
    );
  });

  it('an empty reply is a failed channel too', async () => {
    const t = build({
      reply: async (system) =>
        system.includes('## Instagram') ? '   ' : 'Ok.',
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: CHANNELS,
      improve: 'off',
    });
    expect(out.variations[0].status).toBe('failed');
  });

  it('all channels failed: 502 AI_WRITE_FAILED, thrown inside the meter so nothing is charged', async () => {
    const t = build({ reply: () => Promise.reject(new Error('down')) });
    let thrown: unknown;
    try {
      await t.svc.writeChannels(WS, USER, {
        instruction: 'x',
        channels: CHANNELS,
        improve: 'off',
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(BadGatewayException);
    const ex = thrown as HttpException;
    expect(ex.getStatus()).toBe(502);
    expect((ex.getResponse() as { code: string }).code).toBe('AI_WRITE_FAILED');
    expect(t.aiTokens.executeWithTokens).toHaveBeenCalledTimes(1);
  });

  it('strips Markdown and extra hashtags, and reports both', async () => {
    const t = build({
      reply: async () => '**Schedura** is live.\n\n#a #b #c #d #e #f #g',
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: [{ key: 'a', platform: 'instagram' }],
      improve: 'off',
    });
    expect(out.variations[0].text).toBe('Schedura is live.\n\n#a #b #c #d #e');
    expect(out.variations[0].issues).toEqual([
      { code: 'markdown_removed' },
      { code: 'hashtags_removed', count: 2, limit: 5 },
    ]);
  });

  it('YouTube and Pinterest come back with a title; < and > are stripped', async () => {
    const t = build({
      reply: async (system, _u, o) => {
        expect(o.jsonSchema).toBeDefined();
        return system.includes('## YouTube')
          ? '{"title":"Brew <better> coffee","description":"How we roast."}'
          : '{"title":"Easy Cold Brew","description":"Save it for summer."}';
      },
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: [
        { key: 'y', platform: 'youtube' },
        { key: 'p', platform: 'pinterest' },
      ],
      improve: 'off',
    });
    expect(out.variations[0]).toMatchObject({
      title: 'Brew better coffee',
      text: 'How we roast.',
      issues: [{ code: 'chars_stripped', count: 2 }],
    });
    expect(out.variations[1]).toMatchObject({
      title: 'Easy Cold Brew',
      text: 'Save it for summer.',
    });
  });

  it('an over-limit channel gets one uncharged repair on the fast model, and no trim when it then fits', async () => {
    const long = 'This sentence goes on. '.repeat(20).trim();
    const t = build({
      reply: async (_s, _u, o) =>
        isWriter(o) ? long : 'Shorter now.',
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: [{ key: 'c', platform: 'twitter' }],
      improve: 'off',
    });
    expect(out.variations[0]).toMatchObject({
      text: 'Shorter now.',
      issues: [],
    });
    expect(t.fastCalls()).toHaveLength(1);
    expect(t.fastCalls()[0][0]).toMatch(/shorten/i);
    // Charged per channel, not per model call.
    expect((await t.metered()).tokensUsed).toBe(
      perChannelCost('write_channels', 1),
    );
  });

  it('a repair that is still too long is trimmed at a sentence and says so', async () => {
    const long = 'This sentence goes on. '.repeat(20).trim();
    const t = build({ reply: async () => long });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: [{ key: 'c', platform: 'twitter' }],
      improve: 'off',
    });
    const v = out.variations[0];
    expect(v.text!.length).toBeLessThanOrEqual(280);
    expect(v.text!.endsWith('on.')).toBe(true);
    expect(v.issues).toEqual([{ code: 'trimmed', limit: 280 }]);
  });

  it('a repair that drops a URL is not used', async () => {
    const url = 'https://cafe.example/menu';
    const long = `${'Read about it. '.repeat(20)}${url}`;
    const t = build({
      reply: async (_s, _u, o) =>
        isWriter(o) ? long : 'Short, but no link.',
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: `x ${url}`,
      channels: [{ key: 'c', platform: 'bluesky' }],
      improve: 'off',
    });
    expect(out.variations[0].text).not.toBe('Short, but no link.');
    expect(out.variations[0].issues).toContainEqual({
      code: 'trimmed',
      limit: 300,
    });
  });

  it('a channel left with only hashtags after the trim has failed and is not charged', async () => {
    // One giant URL that can never fit, then a tag block: the trim keeps tags only.
    const url = `https://example.com/${'p'.repeat(400)}`;
    const t = build({
      reply: async (system) =>
        system.includes('## Bluesky') ? `${url}\n\n#a #b` : 'Fine.',
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: [
        { key: 'b', platform: 'bluesky' },
        { key: 'l', platform: 'linkedin' },
      ],
      improve: 'off',
    });
    expect(out.variations[0]).toMatchObject({ key: 'b', status: 'failed' });
    expect(out.variations[0].text).toBeUndefined();
    expect((await t.metered()).tokensUsed).toBe(
      perChannelCost('write_channels', 1),
    );
  });

  it('gives each writer call a deadline with one retry, and the repair its own deadline', async () => {
    const long = 'This sentence goes on. '.repeat(20).trim();
    const t = build({
      reply: async (_s, _u, o) =>
        isWriter(o) ? long : 'Short.',
    });
    await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: [{ key: 'c', platform: 'twitter' }],
      improve: 'off',
    });
    const writer = t.writerCalls()[0][2] as CallOpts & { maxRetries?: number };
    expect(writer.timeoutMs).toBe(40_000);
    expect(writer.maxRetries).toBe(1);
    const repair = t.fastCalls()[0][2] as CallOpts & { maxRetries?: number };
    expect(repair.timeoutMs).toBe(20_000);
    expect(repair.maxRetries).toBe(0);
  });

  it('a writer call that times out is a failed channel, the rest still charge', async () => {
    const t = build({
      reply: async (system) => {
        if (system.includes('## Threads')) {
          throw new Error('Request timed out.');
        }
        return 'Fine.';
      },
    });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: [
        { key: 't', platform: 'threads' },
        { key: 'l', platform: 'linkedin' },
      ],
      improve: 'off',
    });
    expect(out.variations.map((v) => v.status)).toEqual(['failed', 'ok']);
  });

  describe('the Gemini/Groq fallback (no Anthropic key)', () => {
    it('refuses broken JSON for YouTube rather than publishing its braces', async () => {
      const t = build({ claudeReady: false });
      t.aiText.complete.mockImplementation(async (system: string) =>
        system.includes('## YouTube')
          ? '{"title": "Brew", "description": '
          : 'A post.',
      );
      const out = await t.svc.writeChannels(WS, USER, {
        instruction: 'x',
        channels: [
          { key: 'y', platform: 'youtube' },
          { key: 'l', platform: 'linkedin' },
        ],
      });
      expect(out.variations[0].status).toBe('failed');
      expect(out.variations[1].status).toBe('ok');
    });

    it('takes plain prose as the description', async () => {
      const t = build({ claudeReady: false });
      t.aiText.complete.mockResolvedValue('How we roast our beans.');
      const out = await t.svc.writeChannels(WS, USER, {
        instruction: 'x',
        channels: [{ key: 'p', platform: 'pinterest' }],
      });
      expect(out.variations[0]).toMatchObject({
        status: 'ok',
        text: 'How we roast our beans.',
      });
    });
  });

  describe('the prompt improver', () => {
    it('runs once for a multi-channel write and every channel reads the brief', async () => {
      const t = build({
        reply: async (_s, _u, o) =>
          o.jsonSchema === BRIEF_SCHEMA
            ? JSON.stringify({
                goal: 'Announce the menu',
                keyPoints: ['Spring dishes', 'Up 30% on last year'],
              })
            : 'Post.',
      });
      await t.svc.writeChannels(WS, USER, {
        instruction: 'post about our spring menu',
        channels: CHANNELS,
      });
      const improver = t.reply.mock.calls.filter(
        ([, , o]) => o.jsonSchema === BRIEF_SCHEMA,
      );
      expect(improver).toHaveLength(1);
      expect(improver[0][2].model).toBe(CLAUDE_FAST_MODEL);
      expect(improver[0][2].timeoutMs).toBe(2500);
      for (const [, user] of t.writerCalls()) {
        expect(user).toContain('<brief>');
        expect(user).toContain('Announce the menu');
        // Grounded: the invented 30% never reaches a writer.
        expect(user).not.toContain('30%');
        // The raw instruction rides along, so a bad rewrite cannot lose intent.
        expect(user).toContain('<instruction>\npost about our spring menu');
      }
    });

    it("is skipped on 'off'", async () => {
      const t = build();
      await t.svc.writeChannels(WS, USER, {
        instruction: 'post',
        channels: CHANNELS,
        improve: 'off',
      });
      expect(
        t.reply.mock.calls.some(([, , o]) => o.jsonSchema === BRIEF_SCHEMA),
      ).toBe(false);
    });

    it('never fails the request: an improver error writes from the raw instruction', async () => {
      const t = build({
        reply: async (_s, _u, o) => {
          if (o.jsonSchema === BRIEF_SCHEMA) throw new Error('timeout');
          return 'Post.';
        },
      });
      const out = await t.svc.writeChannels(WS, USER, {
        instruction: 'post',
        channels: CHANNELS,
      });
      expect(out.variations.every((v) => v.status === 'ok')).toBe(true);
      for (const [, user] of t.writerCalls())
        expect(user).not.toContain('<brief>');
    });
  });

  it('sums the API tokens of every call into the usage log', async () => {
    const t = build({
      reply: async (_s, _u, o) =>
        o.jsonSchema === BRIEF_SCHEMA ? '{"goal":"g"}' : 'Ok.',
    });
    await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: CHANNELS,
    });
    // 1 improver + 3 writers, 100 in / 20 out each.
    expect(await t.metered()).toMatchObject({
      apiInputTokens: 400,
      apiOutputTokens: 80,
    });
  });

  it('gives each channel its own brand-voice tweak and caps a "many hashtags" voice', async () => {
    const source: BrandVoicePromptSource = {
      voice: {
        ...DEFAULT_BRAND_VOICE_FIELDS,
        tone: ['Warm'],
        description: 'Schedura, a social media scheduler.',
        hashtagsMode: 'many',
        channelTweaks: { linkedin: 'More professional' },
      },
      savedHashtags: [],
    };
    const t = build({ source });
    await t.svc.writeChannels(WS, USER, {
      instruction: 'x',
      channels: CHANNELS,
      improve: 'off',
    });
    const systems = t.writerCalls().map(([s]) => s);
    const instagram = systems.find((s) => s.includes('## Instagram'))!;
    const linkedin = systems.find((s) => s.includes('## LinkedIn'))!;
    expect(instagram).toContain('## Brand voice');
    expect(instagram).toMatch(/never more than 5/i);
    expect(instagram).not.toContain('More professional');
    expect(linkedin).toContain('More professional');
    expect(linkedin).toMatch(/use that name/i);
  });

  it('without an Anthropic key, writes through the shared text service and skips the improver', async () => {
    const t = build({ claudeReady: false });
    const out = await t.svc.writeChannels(WS, USER, {
      instruction: 'post',
      channels: CHANNELS,
    });
    expect(t.claude.generate).not.toHaveBeenCalled();
    expect(t.aiText.complete).toHaveBeenCalledTimes(3);
    expect(out.variations[0]).toMatchObject({
      status: 'ok',
      text: 'Fallback post.',
    });
  });
});
