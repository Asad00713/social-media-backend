import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  BrandVoiceService,
  EMPTY_PROMPT_SOURCE,
} from '../brand-voice/brand-voice.service';
import { AiController } from './ai.controller';
import { ClaudeTextService } from './claude-text.service';
import { ComposerAiService, REWRITE_MODEL } from './composer-ai.service';
import type {
  GenerateCaptionDto,
  GenerateHashtagsDto,
  ImprovePostDto,
  RepurposeContentDto,
  TranslateContentDto,
} from './dto/ai.dto';
import { GroqService } from './groq.service';
import { InboxAiService } from './inbox-ai.service';
import { DATA_RULE, NO_INVENTION, PLAIN_TEXT_RULE } from './prompts';
import { AiTokenService } from './services/ai-token.service';
import { ElevenLabsSttService } from './services/elevenlabs-stt.service';

const WS = '11111111-1111-4111-8111-111111111111';
const USER = { userId: 'user-1' };
const MARKDOWN = '# Launch day\n**Schedura** is *here*.\n* Plan once';
const PLAIN = 'Launch day\nSchedura is here.\n• Plan once';

/**
 * The controller over the REAL prompt builders (a GroqService with no key),
 * with the model calls mocked: Claude through ClaudeTextService, Groq
 * through completeRaw.
 */
function setup(opts: { claudeReady: boolean; reply?: string }) {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  const groq = new GroqService({
    get: () => undefined,
  } as unknown as ConfigService);
  const completeRaw = jest
    .spyOn(groq, 'completeRaw')
    .mockResolvedValue(opts.reply ?? MARKDOWN);
  const claude = {
    isReady: jest.fn(() => opts.claudeReady),
    complete: jest.fn<
      Promise<string>,
      [system: string, user: string, opts?: { model?: string }]
    >(() => Promise.resolve(opts.reply ?? MARKDOWN)),
  };
  const tokens = {
    executeWithTokens: jest.fn(
      async (
        _w: string,
        _u: string,
        _op: string,
        _p: string | undefined,
        _s: string,
        fn: () => Promise<{ result: unknown }>,
      ) => ({ result: (await fn()).result, usage: { tokensDeducted: 5 } }),
    ),
    getWorkspaceAiUsage: jest.fn(() =>
      Promise.resolve({
        used: 10,
        limit: 1000,
        extraPurchased: 0,
        remaining: 990,
        resetsAt: null,
      }),
    ),
  };
  const brandVoice = {
    loadPromptSource: jest.fn(() =>
      Promise.resolve({ ...EMPTY_PROMPT_SOURCE, brandName: 'Schedura' }),
    ),
  };
  const controller = new AiController(
    groq,
    tokens as unknown as AiTokenService,
    { isReady: () => false } as unknown as ElevenLabsSttService,
    {} as ComposerAiService,
    {} as InboxAiService,
    brandVoice as unknown as BrandVoiceService,
    claude as unknown as ClaudeTextService,
  );
  return { controller, claude, completeRaw, tokens };
}

type Route = (c: AiController) => Promise<{ content: string }>;

const ROUTES: [string, Route, string][] = [
  [
    'improve',
    (c) =>
      c.improvePost(WS, USER, {
        originalPost: 'We are launching our scheduler next week.',
        platform: 'linkedin',
        improvementFocus: 'make it shorter without losing the point',
      } as ImprovePostDto),
    '<post>',
  ],
  [
    'translate',
    (c) =>
      c.translateContent(WS, USER, {
        content: 'Meet Schedura',
        targetLanguage: 'French',
        platform: 'linkedin',
      } as TranslateContentDto),
    '<content>',
  ],
  [
    'generate/caption',
    (c) =>
      c.generateCaption(WS, USER, {
        description: 'A scheduler for small teams',
        platform: 'instagram',
      } as GenerateCaptionDto),
    '<description>',
  ],
  [
    'repurpose',
    (c) =>
      c.repurposeContent(WS, USER, {
        originalContent: 'A long LinkedIn post about our launch.',
        sourcePlatform: 'linkedin',
        targetPlatform: 'twitter',
      } as RepurposeContentDto),
    '<original>',
  ],
];

describe('AiController writing routes', () => {
  afterEach(() => jest.restoreAllMocks());

  describe.each(ROUTES)('/%s', (_name, run, tag) => {
    it('runs on Claude with REWRITE_MODEL when it is ready; Groq is not called', async () => {
      const { controller, claude, completeRaw } = setup({ claudeReady: true });
      await run(controller);
      expect(claude.complete).toHaveBeenCalledTimes(1);
      expect(claude.complete.mock.calls[0][2]).toEqual({
        model: REWRITE_MODEL,
      });
      expect(completeRaw).not.toHaveBeenCalled();
    });

    it('falls back to Groq only when Claude is not configured', async () => {
      const { controller, claude, completeRaw } = setup({
        claudeReady: false,
      });
      await run(controller);
      expect(completeRaw).toHaveBeenCalledTimes(1);
      expect(claude.complete).not.toHaveBeenCalled();
    });

    it('sends the text in data tags with the data, no-invention and plain-text rules', async () => {
      const { controller, claude } = setup({ claudeReady: true });
      await run(controller);
      const [system, user] = claude.complete.mock.calls[0];
      expect(user).toContain(tag);
      expect(system).toContain(DATA_RULE);
      expect(system).toContain(PLAIN_TEXT_RULE);
      if (_name !== 'translate') expect(system).toContain(NO_INVENTION);
      else expect(system).toMatch(/Add nothing/);
    });

    it('returns plain text, from Claude and from Groq', async () => {
      for (const claudeReady of [true, false]) {
        const { controller } = setup({ claudeReady });
        expect((await run(controller)).content).toBe(PLAIN);
      }
    });

    it('a Claude failure is not retried on Groq', async () => {
      const { controller, claude, completeRaw } = setup({ claudeReady: true });
      claude.complete.mockRejectedValueOnce(new Error('overloaded'));
      await expect(run(controller)).rejects.toThrow('overloaded');
      expect(completeRaw).not.toHaveBeenCalled();
    });
  });

  it('/translate tells the model to keep the brand name', async () => {
    const { controller, claude } = setup({ claudeReady: true });
    await ROUTES[1][1](controller);
    expect(claude.complete.mock.calls[0][1]).toContain(
      '<keep>\nSchedura\n</keep>',
    );
  });

  it('/generate/caption carries the brand name in the system prompt', async () => {
    const { controller, claude } = setup({ claudeReady: true });
    await ROUTES[2][1](controller);
    expect(claude.complete.mock.calls[0][0]).toContain('"Schedura"');
  });

  describe('/generate/hashtags', () => {
    const ask = (platform: string, count?: number) =>
      ({
        topic: 'Coffee for small cafes',
        platform,
        count,
      }) as unknown as GenerateHashtagsDto;

    it('runs on Claude and clamps the request to the Instagram cap of 5', async () => {
      const { controller, claude } = setup({
        claudeReady: true,
        reply: '#a1 #a2 #a3\n#a4\n#a5\n#a6\n#a7\n#a8',
      });
      const out = await controller.generateHashtags(
        WS,
        USER,
        ask('instagram', 8),
      );
      expect(out.hashtags).toEqual(['#a1', '#a2', '#a3', '#a4', '#a5']);
      const user = claude.complete.mock.calls[0][1];
      expect(user).toContain('Suggest 5 hashtags');
      expect(user).toContain('<topic>');
    });

    it.each([
      ['twitter', 2],
      ['threads', 1],
      ['linkedin', 3],
      ['facebook', 2],
      ['youtube', 3],
      ['instagram', 5],
    ])('%s never returns more than %i', async (platform, cap) => {
      const { controller } = setup({
        claudeReady: true,
        reply: '#a #b #c #d #e #f #g #h #i #j',
      });
      const out = await controller.generateHashtags(
        WS,
        USER,
        ask(platform, 30),
      );
      expect(out.hashtags).toHaveLength(cap);
    });

    it('keeps a request under the cap', async () => {
      const { controller } = setup({
        claudeReady: true,
        reply: '#a #b #c #d #e',
      });
      const out = await controller.generateHashtags(
        WS,
        USER,
        ask('instagram', 2),
      );
      expect(out.hashtags).toEqual(['#a', '#b']);
    });

    it('Pinterest returns [] with no model call and nothing charged', async () => {
      const { controller, claude, completeRaw, tokens } = setup({
        claudeReady: true,
      });
      const out = await controller.generateHashtags(
        WS,
        USER,
        ask('pinterest', 8),
      );
      expect(out.hashtags).toEqual([]);
      expect(out.usage).toEqual({
        success: true,
        tokensDeducted: 0,
        tokensRemaining: 990,
        monthlyLimit: 1000,
        resetsAt: null,
      });
      expect(tokens.executeWithTokens).not.toHaveBeenCalled();
      expect(claude.complete).not.toHaveBeenCalled();
      expect(completeRaw).not.toHaveBeenCalled();
    });

    it('reads tags out of a Markdown reply', async () => {
      const { controller } = setup({
        claudeReady: false,
        reply: '**Here are some:**\n* #coffee\n* #SmallBiz',
      });
      const out = await controller.generateHashtags(WS, USER, ask('instagram'));
      expect(out.hashtags).toEqual(['#coffee', '#SmallBiz']);
    });
  });

  it('/status reports Claude when it is configured', () => {
    const { controller } = setup({ claudeReady: true });
    expect(controller.getStatus()).toMatchObject({
      configured: true,
      model: REWRITE_MODEL,
    });
  });
});
