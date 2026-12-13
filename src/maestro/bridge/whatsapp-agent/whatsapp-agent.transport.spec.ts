import { InMemoryAgentCoordinationStore } from '../../../../test/fakes/agent-coordination.fake';
import { AgentApiError } from './agent-api.client';
import { AgentSendLimiter } from './agent-send-limiter';
import {
  WA_AGENT_MAX_TEXT,
  WhatsAppAgentTransport,
  splitForWhatsApp,
  type AgentContext,
} from './whatsapp-agent.transport';

describe('splitForWhatsApp', () => {
  it('leaves a short reply alone', () => {
    expect(splitForWhatsApp('hello')).toEqual(['hello']);
  });

  it('prefers a paragraph break', () => {
    const a = 'a'.repeat(3000);
    const b = 'b'.repeat(2000);
    expect(splitForWhatsApp(`${a}\n\n${b}`)).toEqual([a, b]);
  });

  it('falls back to a sentence break', () => {
    const a = `${'a'.repeat(3000)}.`;
    const b = 'b'.repeat(2000);
    expect(splitForWhatsApp(`${a} ${b}`)).toEqual([a, b]);
  });

  it('hard-cuts a run with no break, never past the cap', () => {
    const parts = splitForWhatsApp('z'.repeat(10_000));
    expect(parts.map((p) => p.length)).toEqual([4096, 4096, 1808]);
  });

  it('never splits a surrogate pair', () => {
    const text = `${'x'.repeat(WA_AGENT_MAX_TEXT - 1)}😀tail`;
    const parts = splitForWhatsApp(text);
    expect(parts.every((p) => p.length <= WA_AGENT_MAX_TEXT)).toBe(true);
    expect(parts.join('')).toBe(text);
    expect(parts[1].startsWith('😀')).toBe(true);
  });
});

describe('WhatsAppAgentTransport', () => {
  const ctx = {
    row: { id: 'row-1' },
    apiKey: 'k',
    to: 'user:1',
  } as unknown as AgentContext;

  function build() {
    const api = {
      sendText: jest.fn().mockResolvedValue({ messageId: 'wamid.x' }),
      markRead: jest.fn().mockResolvedValue(undefined),
    };
    const transport = new WhatsAppAgentTransport(
      {} as never,
      api as never,
      new AgentSendLimiter(new InMemoryAgentCoordinationStore()),
      {} as never,
      {} as never,
    );
    transport.backoffMs = () => 1;
    return { transport, api };
  }

  afterEach(() => jest.useRealTimers());

  it('refreshes the typing indicator every 20 s until stopped', async () => {
    jest.useFakeTimers();
    const { transport, api } = build();
    const typing = transport.startTyping(ctx, 'wamid.in');
    await jest.advanceTimersByTimeAsync(0);
    expect(api.markRead).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(api.markRead).toHaveBeenCalledTimes(2);
    expect(api.markRead).toHaveBeenLastCalledWith('k', 'wamid.in', {
      typing: true,
    });
    typing.stop();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(api.markRead).toHaveBeenCalledTimes(2);
  });

  it('the first send stops the typing refresh', async () => {
    jest.useFakeTimers();
    const { transport, api } = build();
    const typing = transport.startTyping(ctx, 'wamid.in');
    await jest.advanceTimersByTimeAsync(0);
    await transport.replier(ctx, typing).sendText('answer');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(api.markRead).toHaveBeenCalledTimes(1);
    expect(api.sendText).toHaveBeenCalledWith('k', 'user:1', 'answer', {
      previewUrl: false,
    });
  });

  it('asks for a link preview when the chunk carries a URL', async () => {
    const { transport, api } = build();
    await transport.replier(ctx).sendText('see https://x.test/a.jpg');
    expect(api.sendText).toHaveBeenCalledWith(
      'k',
      'user:1',
      'see https://x.test/a.jpg',
      {
        previewUrl: true,
      },
    );
  });

  it.each([
    ['a 500', new AgentApiError('api', 500, 2), 1],
    ['a read timeout', new AgentApiError('timeout', 0, null), 1],
    ['a dropped connection', new AgentApiError('network', 0, null), 1],
    ['a 400', new AgentApiError('api', 400, 131009), 1],
    ['a 403 (not the creator)', new AgentApiError('api', 403, 131005), 1],
    ['a 429', new AgentApiError('api', 429, 130429), 4],
    ['a 503 (not accepted)', new AgentApiError('api', 503, 131016), 4],
  ])(
    '%s: the right number of attempts, never throws',
    async (_n, err, attempts) => {
      const { transport, api } = build();
      api.sendText.mockRejectedValue(err);
      await expect(
        transport.replier(ctx).sendText('hi'),
      ).resolves.toBeUndefined();
      expect(api.sendText).toHaveBeenCalledTimes(attempts);
    },
  );

  it('sendChoices renders a numbered list', async () => {
    const { transport, api } = build();
    await transport.replier(ctx).sendChoices('Pick one', ['A', 'B']);
    expect((api.sendText.mock.calls[0] as unknown[])[2]).toBe(
      'Pick one\n\n1. A\n2. B\n\nReply with the number.',
    );
  });
});
