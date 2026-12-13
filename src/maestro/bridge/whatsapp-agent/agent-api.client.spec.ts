import { FakeAgentApi } from '../../../../test/fakes/whatsapp-agent-api.fake';
import {
  AgentApiError,
  WhatsAppAgentApiClient,
  isInt64String,
  parseError,
  readNextOffset,
} from './agent-api.client';

const KEY = 'wa-agent-secret-KEY-0123456789';

describe('WhatsAppAgentApiClient (against the fake Agent API)', () => {
  let fake: FakeAgentApi;
  let client: WhatsAppAgentApiClient;

  beforeEach(async () => {
    fake = await new FakeAgentApi().start();
    client = new WhatsAppAgentApiClient({ baseUrl: fake.baseUrl });
  });
  afterEach(() => fake.stop());

  it('sends the key as a Bearer header and the documented query params', async () => {
    fake.addAgent(KEY);
    await client.getUpdates(KEY, { offset: '0', limit: 100, timeout: 0 });
    const [req] = fake.polls();
    expect(req.key).toBe(KEY);
    expect(req.query.get('offset')).toBe('0');
    expect(req.query.get('limit')).toBe('100');
    expect(req.query.get('timeout')).toBe('0');
  });

  it('parses a 200: agent id, messages, contacts, next_offset', async () => {
    fake.addAgent(KEY, { agentId: '777', profileName: 'Asad' });
    fake.push(KEY, { id: 'wamid.1', text: { body: 'hi' } });
    const r = await client.getUpdates(KEY, { offset: '0', timeout: 0 });
    expect(r.status).toBe(200);
    if (r.status !== 200) return;
    expect(r.agentId).toBe('777');
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0].text?.body).toBe('hi');
    expect(r.contacts[0].profile?.name).toBe('Asad');
    expect(r.nextOffset).toBe('1001');
  });

  it('keeps a next_offset past 2^53 exact (never a JS number)', async () => {
    const big = 2n ** 62n + 12345n; // far past Number.MAX_SAFE_INTEGER
    fake.addAgent(KEY, { firstOffset: big });
    fake.push(KEY, { id: 'wamid.1', text: { body: 'hi' } });
    const r = await client.getUpdates(KEY, {
      offset: big.toString(),
      timeout: 0,
    });
    expect(r.status === 200 && r.nextOffset).toBe((big + 1n).toString());
    // And the same string goes back out unchanged.
    await client.getUpdates(KEY, { offset: (big + 1n).toString(), timeout: 0 });
    expect(fake.polls().at(-1)?.query.get('offset')).toBe(
      (big + 1n).toString(),
    );
  });

  it('returns 204 when the poll times out empty', async () => {
    fake.addAgent(KEY);
    await expect(
      client.getUpdates(KEY, { offset: '1000', timeout: 0 }),
    ).resolves.toEqual({ status: 204 });
  });

  it.each([
    ['an unknown key', 400, 100, true],
    ['a rate limit', 429, 130429, false],
    ['a replaced poll', 409, 1752041, false],
    ['a server error', 500, 2, false],
  ])(
    'maps %s to AgentApiError with the code (keyRejected=%s)',
    async (_name, http, code, keyRejected) => {
      fake.addAgent(KEY);
      if (http === 400) fake.revoke(KEY);
      else fake.failNext('updates', { status: http, code });
      const err = await client
        .getUpdates(KEY, { offset: '0', timeout: 0 })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentApiError);
      const e = err as AgentApiError;
      expect(e.http).toBe(http);
      expect(e.code).toBe(code);
      expect(e.isKeyRejected()).toBe(keyRejected);
      expect(e.fbtraceId).toBe('FAKE-TRACE');
    },
  );

  it('a missing Authorization header is 401 code 190, also a rejected key', async () => {
    const err = (await client
      .getUpdates('', { offset: '0', timeout: 0 })
      .catch((e: unknown) => e)) as AgentApiError;
    expect(err.http).toBe(401);
    expect(err.code).toBe(190);
    expect(err.isKeyRejected()).toBe(true);
  });

  it('never puts the key in an error message, stack or JSON form', async () => {
    const errors: unknown[] = [];
    errors.push(
      await client
        .getUpdates(KEY, { offset: '0', timeout: 0 })
        .catch((e: unknown) => e),
    );
    errors.push(
      await client.sendText(KEY, 'user:1', 'x').catch((e: unknown) => e),
    );
    const dead = new WhatsAppAgentApiClient({ baseUrl: 'http://127.0.0.1:1' });
    errors.push(await dead.markRead(KEY, 'wamid.1').catch((e: unknown) => e));
    for (const e of errors) {
      expect(e).toBeInstanceOf(AgentApiError);
      const err = e as AgentApiError;
      const all = `${err.message}\n${err.stack}\n${JSON.stringify(err)}\n${String(err.details)}`;
      expect(all).not.toContain(KEY);
    }
    expect((errors[2] as AgentApiError).kind).toBe('network');
  });

  it('sendText posts the documented body and returns the wamid', async () => {
    const a = fake.addAgent(KEY, { creator: 'user:42' });
    const r = await client.sendText(KEY, 'user:42', 'hello', {
      previewUrl: true,
    });
    expect(r.messageId).toBe('wamid.out.1');
    expect(a.sent).toEqual([
      { to: 'user:42', body: 'hello', previewUrl: true },
    ]);
  });

  it('sendText to anyone but the creator is 403 code 131005', async () => {
    fake.addAgent(KEY, { creator: 'user:42' });
    const e = (await client
      .sendText(KEY, 'user:99', 'x')
      .catch((x: unknown) => x)) as AgentApiError;
    expect(e.http).toBe(403);
    expect(e.code).toBe(131005);
  });

  it('markRead sends the typing indicator when asked', async () => {
    const a = fake.addAgent(KEY);
    await client.markRead(KEY, 'wamid.9', { typing: true });
    await client.markRead(KEY, 'wamid.10');
    expect(a.statuses).toEqual([
      { messageId: 'wamid.9', typing: true },
      { messageId: 'wamid.10', typing: false },
    ]);
  });

  it('an outer abort ends a held poll as kind "aborted"', async () => {
    fake.addAgent(KEY);
    fake.maxHoldMs = 5000;
    const ac = new AbortController();
    const p = client.getUpdates(
      KEY,
      { offset: '1000', timeout: 25 },
      ac.signal,
    );
    setTimeout(() => ac.abort(), 30);
    const e = (await p.catch((x: unknown) => x)) as AgentApiError;
    expect(e.kind).toBe('aborted');
  });

  it('refuses an offset that is not a signed 64-bit integer', async () => {
    await expect(client.getUpdates(KEY, { offset: '1.5' })).rejects.toThrow(
      /64-bit/,
    );
  });
});

describe('agent API helpers', () => {
  it('readNextOffset takes the key, not a look-alike inside a string', () => {
    const raw =
      '{"entry":[{"changes":[{"value":{"messages":[{"text":{"body":"\\"next_offset\\": 5"}}]}}]}],"next_offset": 9223372036854775807}';
    expect(readNextOffset(raw)).toBe('9223372036854775807');
    expect(readNextOffset('{"x":1}')).toBeNull();
  });

  it('isInt64String bounds the range', () => {
    expect(isInt64String('9223372036854775807')).toBe(true);
    expect(isInt64String('9223372036854775808')).toBe(false);
    expect(isInt64String('-9223372036854775808')).toBe(true);
    expect(isInt64String('12a')).toBe(false);
  });

  it('parseError survives a non-JSON body', () => {
    const e = parseError(502, '<html>bad gateway</html>');
    expect(e.http).toBe(502);
    expect(e.code).toBeNull();
  });
});
