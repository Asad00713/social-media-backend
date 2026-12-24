import { BadGatewayException, NotFoundException } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import {
  AUTOCOMPLETE_MAX_TOKENS,
  AUTOCOMPLETE_TIMEOUT_MS,
  AutocompleteService,
  type AutocompleteRequest,
} from './autocomplete.service';
import { CLAUDE_FAST_MODEL } from '../claude-text.service';
import type { ClaudeTextService } from '../claude-text.service';
import type { AutocompleteGateService } from './autocomplete-gate.service';
import type { AutocompleteContextService } from './autocomplete-context.service';
import type { AutocompleteLimiter } from './autocomplete-limiter.service';
import { AUTOCOMPLETE_SYSTEM_PROMPT } from './lib/completion-prompt';

// No test here reaches a model: ClaudeTextService is a stub.
const WS = '22222222-2222-4222-8222-222222222222';
const caller = { userId: 'u1', email: 'a@example.test' };

function setup() {
  const claude = {
    isReady: jest.fn().mockReturnValue(true),
    generate: jest.fn().mockResolvedValue({
      text: ' your order',
      inputTokens: 300,
      outputTokens: 4,
      model: CLAUDE_FAST_MODEL,
    }),
  };
  const gate = { allows: jest.fn().mockResolvedValue(true) };
  const context = {
    suggestionsOn: jest.fn().mockResolvedValue(true),
    load: jest.fn().mockResolvedValue({
      surface: 'composer',
      pastWriting: ['old caption'],
    }),
  };
  const limiter = {
    exhausted: jest.fn().mockResolvedValue(false),
    consume: jest.fn().mockResolvedValue(true),
  };
  const svc = new AutocompleteService(
    claude as unknown as ClaudeTextService,
    gate as unknown as AutocompleteGateService,
    context as unknown as AutocompleteContextService,
    limiter as unknown as AutocompleteLimiter,
  );
  return { svc, claude, gate, context, limiter };
}

const req = (over: Partial<AutocompleteRequest> = {}): AutocompleteRequest => ({
  workspaceId: WS,
  surface: 'composer',
  text: 'Thanks for',
  ...over,
});

describe('AutocompleteService', () => {
  it('returns the cleaned continuation from Haiku, thinking off, short and timed', async () => {
    const { svc, claude, limiter } = setup();
    expect(await svc.complete(req({ platform: 'linkedin' }), caller)).toEqual({
      completion: ' your order',
    });
    const [system, user, opts] = claude.generate.mock.calls[0] as [
      string,
      string,
      unknown,
    ];
    expect(system).toBe(AUTOCOMPLETE_SYSTEM_PROMPT);
    expect(user).toContain(
      '<text_before_cursor>Thanks for</text_before_cursor>',
    );
    expect(user).toContain('- old caption');
    expect(opts).toEqual({
      model: 'claude-haiku-5-5',
      maxTokens: AUTOCOMPLETE_MAX_TOKENS,
      effort: 'low',
      disableThinking: true,
      timeoutMs: AUTOCOMPLETE_TIMEOUT_MS,
      maxRetries: 0,
    });
    expect(AUTOCOMPLETE_TIMEOUT_MS).toBe(2500);
    expect(limiter.consume).toHaveBeenCalledWith('u1');
  });

  it('passes the request scope to the gate and the context', async () => {
    const { svc, gate, context } = setup();
    await svc.complete(
      req({ surface: 'inbox', conversationId: 'c1', platform: 'x' }),
      caller,
    );
    expect(gate.allows).toHaveBeenCalledWith('inbox', WS, caller);
    expect(context.load).toHaveBeenCalledWith({
      surface: 'inbox',
      userId: 'u1',
      workspaceId: WS,
      platform: 'x',
      conversationId: 'c1',
    });
  });

  describe("every quiet 'no' is { completion: '' } with no model call", () => {
    it('too little typed', async () => {
      const { svc, claude, gate } = setup();
      expect(await svc.complete(req({ text: ' ab ' }), caller)).toEqual({
        completion: '',
      });
      expect(gate.allows).not.toHaveBeenCalled();
      expect(claude.generate).not.toHaveBeenCalled();
    });

    it('the cursor is inside a word', async () => {
      const { svc, claude } = setup();
      expect(
        await svc.complete(req({ text: 'Hello wor', after: 'ld' }), caller),
      ).toEqual({ completion: '' });
      expect(claude.generate).not.toHaveBeenCalled();
    });

    it('no ANTHROPIC_API_KEY', async () => {
      const { svc, claude } = setup();
      claude.isReady.mockReturnValue(false);
      expect(await svc.complete(req(), caller)).toEqual({ completion: '' });
      expect(claude.generate).not.toHaveBeenCalled();
    });

    it('the surface is closed for this caller (launch or plan)', async () => {
      const { svc, claude, context, limiter } = setup();
      const gateOff = setup();
      gateOff.gate.allows.mockResolvedValue(false);
      expect(await gateOff.svc.complete(req(), caller)).toEqual({
        completion: '',
      });
      expect(gateOff.claude.generate).not.toHaveBeenCalled();
      expect(gateOff.limiter.consume).not.toHaveBeenCalled();
      // Control: the same request with the gate open does call the model.
      await svc.complete(req(), caller);
      expect(claude.generate).toHaveBeenCalled();
      expect(context.load).toHaveBeenCalled();
      expect(limiter.consume).toHaveBeenCalled();
    });

    it('the user turned writing suggestions off', async () => {
      const { svc, claude, context, limiter } = setup();
      context.suggestionsOn.mockResolvedValue(false);
      expect(await svc.complete(req(), caller)).toEqual({ completion: '' });
      expect(context.suggestionsOn).toHaveBeenCalledWith('u1');
      expect(context.load).not.toHaveBeenCalled();
      expect(limiter.consume).not.toHaveBeenCalled();
      expect(claude.generate).not.toHaveBeenCalled();
    });

    it('the hourly limit is used up (checked before any context is read)', async () => {
      const { svc, claude, context, limiter } = setup();
      limiter.exhausted.mockResolvedValue(true);
      expect(await svc.complete(req(), caller)).toEqual({ completion: '' });
      expect(context.load).not.toHaveBeenCalled();
      expect(claude.generate).not.toHaveBeenCalled();
    });

    it('the last suggestion of the hour was taken concurrently', async () => {
      const { svc, claude, limiter } = setup();
      limiter.consume.mockResolvedValue(false);
      expect(await svc.complete(req(), caller)).toEqual({ completion: '' });
      expect(claude.generate).not.toHaveBeenCalled();
    });

    it('an inbox conversation on Threads (the context refuses it)', async () => {
      const { svc, claude, context, limiter } = setup();
      context.load.mockResolvedValue(null);
      expect(
        await svc.complete(
          req({ surface: 'inbox', conversationId: 'c1' }),
          caller,
        ),
      ).toEqual({ completion: '' });
      expect(claude.generate).not.toHaveBeenCalled();
      // Nothing was sent, so nothing was spent.
      expect(limiter.consume).not.toHaveBeenCalled();
    });

    it('the model call times out', async () => {
      const { svc, claude } = setup();
      claude.generate.mockRejectedValue(
        new Anthropic.APIConnectionTimeoutError(),
      );
      expect(await svc.complete(req(), caller)).toEqual({ completion: '' });
    });

    it('the model refuses or the API fails', async () => {
      const { svc, claude } = setup();
      claude.generate.mockRejectedValue(new BadGatewayException());
      expect(await svc.complete(req(), caller)).toEqual({ completion: '' });
      claude.generate.mockRejectedValue(new Error('500'));
      expect(await svc.complete(req(), caller)).toEqual({ completion: '' });
    });

    it('the model returns only an echo of the typed text', async () => {
      const { svc, claude } = setup();
      claude.generate.mockResolvedValue({
        text: 'Thanks for',
        inputTokens: 1,
        outputTokens: 1,
        model: CLAUDE_FAST_MODEL,
      });
      expect(await svc.complete(req(), caller)).toEqual({ completion: '' });
    });
  });

  it('a caller outside the workspace gets the 404, not a quiet empty', async () => {
    const { svc, gate, claude } = setup();
    gate.allows.mockRejectedValue(new NotFoundException('Not found'));
    await expect(svc.complete(req(), caller)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(claude.generate).not.toHaveBeenCalled();
  });

  it('never logs what was typed or suggested', async () => {
    const { svc } = setup();
    const logs: string[] = [];
    const logger = (svc as unknown as { logger: Record<string, jest.Mock> })
      .logger;
    jest
      .spyOn(logger as never, 'log' as never)
      .mockImplementation(((m: string) => logs.push(m)) as never);
    jest
      .spyOn(logger as never, 'warn' as never)
      .mockImplementation(((m: string) => logs.push(m)) as never);
    await svc.complete(req({ text: 'SECRET draft words' }), caller);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join(' ')).not.toMatch(
      /SECRET|draft words|your order|old caption/,
    );
    expect(logs.join(' ')).toMatch(/ms=\d+/);
  });
});
