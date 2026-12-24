import {
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

// The SDK is mocked: no test here reaches a live model.
const create = jest.fn();
const betaCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    messages: { create },
    beta: { messages: { create: betaCreate } },
  })),
}));

import Anthropic from '@anthropic-ai/sdk';
import {
  CAPTION_WRITER_FALLBACKS,
  CAPTION_WRITER_MODEL,
  CLAUDE_FAST_MODEL,
  CLAUDE_VISION_MODEL,
  ClaudeTextService,
} from './claude-text.service';

function service(key: string | null = 'sk-test') {
  return new ClaudeTextService({
    get: jest.fn().mockReturnValue(key ?? undefined),
  } as unknown as ConfigService);
}

function reply(text: string, stop_reason = 'end_turn') {
  return {
    stop_reason,
    model: 'claude-haiku-5-5',
    usage: { input_tokens: 120, output_tokens: 45 },
    content: [
      { type: 'thinking', thinking: '' },
      { type: 'text', text },
    ],
  };
}

describe('ClaudeTextService', () => {
  beforeEach(() => {
    create.mockReset();
    betaCreate.mockReset();
    (Anthropic as unknown as jest.Mock).mockClear();
  });

  it('is not ready without ANTHROPIC_API_KEY and refuses to call', async () => {
    const svc = service(null);
    expect(svc.isReady()).toBe(false);
    await expect(svc.complete('s', 'u')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('sends the system prompt and the user text as separate fields, on Haiku at low effort', async () => {
    create.mockResolvedValue(reply('  done  '));
    const out = await service().complete('SYSTEM', 'USER');
    expect(out).toBe('done');
    const body = create.mock.calls[0][0];
    expect(body.model).toBe(CLAUDE_FAST_MODEL);
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.system).toBe('SYSTEM');
    expect(body.messages).toEqual([{ role: 'user', content: 'USER' }]);
    expect(body.output_config).toEqual({ effort: 'low' });
    // The 5.5 models reject non-default sampling values.
    expect(body).not.toHaveProperty('temperature');
  });

  it('describes an image on Sonnet as a base64 image block before the text', async () => {
    create.mockResolvedValue(reply('A red bike.'));
    await service().describeImage('S', 'Describe', {
      mimeType: 'image/png',
      data: 'AAAA',
    });
    const body = create.mock.calls[0][0];
    expect(body.model).toBe(CLAUDE_VISION_MODEL);
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body.messages[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
      },
      { type: 'text', text: 'Describe' },
    ]);
  });

  it('turns a refusal into a 502 rather than returning empty text', async () => {
    create.mockResolvedValue(reply('', 'refusal'));
    await expect(service().complete('s', 'u')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  describe('generate', () => {
    it('returns the text with the API token usage', async () => {
      create.mockResolvedValue(reply(' hi '));
      const out = await service().generate('S', 'U');
      expect(out).toEqual({
        text: 'hi',
        inputTokens: 120,
        outputTokens: 45,
        model: 'claude-haiku-5-5',
      });
    });

    it('passes model, effort, max_tokens and a JSON schema through', async () => {
      create.mockResolvedValue(reply('{}'));
      await service().generate('S', 'U', {
        model: 'claude-sonnet-5-5',
        effort: 'medium',
        maxTokens: 800,
        jsonSchema: { type: 'object' },
      });
      const body = create.mock.calls[0][0];
      expect(body.model).toBe('claude-sonnet-5-5');
      expect(body.max_tokens).toBe(800);
      expect(body.output_config).toEqual({
        effort: 'medium',
        format: { type: 'json_schema', schema: { type: 'object' } },
      });
      expect(body).not.toHaveProperty('thinking');
    });

    it('gives a timed call its timeout and no retries', async () => {
      create.mockResolvedValue(reply('x'));
      await service().generate('S', 'U', { timeoutMs: 2500 });
      expect(create.mock.calls[0][1]).toEqual({ timeout: 2500, maxRetries: 0 });
    });

    it('turns thinking off only when asked (a few-token reply has no room for it)', async () => {
      create.mockResolvedValue(reply('x'));
      await service().generate('S', 'U', { disableThinking: true });
      await service().generate('S', 'U', { disableThinking: false });
      const [on, off] = create.mock.calls as Array<[Record<string, unknown>]>;
      expect(on[0].thinking).toEqual({ type: 'disabled' });
      expect(off[0]).not.toHaveProperty('thinking');
    });

    it('lets a timed call keep one retry when asked (a 429 or 529 is worth one)', async () => {
      create.mockResolvedValue(reply('x'));
      await service().generate('S', 'U', { timeoutMs: 40_000, maxRetries: 1 });
      expect(create.mock.calls[0][1]).toEqual({
        timeout: 40_000,
        maxRetries: 1,
      });
    });

    it('sends server-side fallbacks through the beta endpoint', async () => {
      betaCreate.mockResolvedValue(reply('ok'));
      await service().generate('S', 'U', {
        model: 'claude-sonnet-5-5',
        fallbackModels: ['claude-sonnet-5'],
      });
      expect(create).not.toHaveBeenCalled();
      const body = betaCreate.mock.calls[0][0];
      expect(body.betas).toEqual(['server-side-fallback-2026-07-01']);
      expect(body.fallbacks).toEqual([{ model: 'claude-sonnet-5' }]);
      expect(body.model).toBe('claude-sonnet-5-5');
    });

    it('a refusal the whole fallback chain made is still a 502', async () => {
      betaCreate.mockResolvedValue(reply('', 'refusal'));
      await expect(
        service().generate('S', 'U', { fallbackModels: ['claude-sonnet-5'] }),
      ).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('complete() keeps its old request shape exactly', async () => {
      create.mockResolvedValue(reply('x'));
      await service().complete('S', 'U');
      const [body, options] = create.mock.calls[0];
      expect(Object.keys(body).sort()).toEqual(
        ['max_tokens', 'messages', 'model', 'output_config', 'system'].sort(),
      );
      expect(body.max_tokens).toBe(4096);
      expect(options).toBeUndefined();
    });
  });
});

describe('caption writer model (launch choice: Haiku 5.5)', () => {
  it('writes captions on Haiku 5.5, which write_channels is priced for', () => {
    expect(CAPTION_WRITER_MODEL).toBe('claude-haiku-5-5');
  });

  it('sends no server-side fallbacks on Haiku, which has none (the request would 400)', () => {
    expect(CAPTION_WRITER_FALLBACKS).toEqual([]);
  });
});
