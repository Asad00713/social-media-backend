/* eslint-disable @typescript-eslint/require-await -- test doubles are loosely typed */
import { Logger } from '@nestjs/common';
import {
  SENDER_BASE_URL,
  SenderApiError,
  SenderClient,
  SenderDisabledError,
  type SenderHttp,
} from './sender.client';

function urlOf(u: string | URL | Request): string {
  return typeof u === 'string' ? u : u instanceof URL ? u.href : u.url;
}

function bodyOf(b: BodyInit | null | undefined): string {
  return typeof b === 'string' ? b : '';
}

const TOKEN = 'tok_secret_value_123';

function reply(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function harness(responses: Response[], token: string | null = TOKEN) {
  const calls: { url: string; init: RequestInit }[] = [];
  const sleeps: number[] = [];
  const http: SenderHttp = {
    fetch: jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: urlOf(url), init: init ?? {} });
      const next = responses.shift();
      if (!next) throw new Error('no more responses');
      return next;
    }) as unknown as typeof fetch,
    sleep: jest.fn(async (ms: number) => {
      sleeps.push(ms);
    }),
  };
  const client = new SenderClient({ token }, http);
  return { client, calls, sleeps, http };
}

describe('SenderClient', () => {
  it('sends Bearer auth, JSON, and a timeout signal to the v2 base', async () => {
    const { client, calls } = harness([reply(201, { data: { id: 'abc' } })]);
    const res = await client.upsertSubscriber({
      email: 'ada@example.com',
      firstname: 'Ada',
      lastname: '',
      fields: { '{{plan}}': 'pro' },
      groups: ['g1'],
    });
    expect(res).toEqual({ id: 'abc' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${SENDER_BASE_URL}/subscribers`);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers['Content-Type']).toBe('application/json');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(bodyOf(calls[0].init.body))).toEqual({
      email: 'ada@example.com',
      firstname: 'Ada',
      lastname: '',
      fields: { '{{plan}}': 'pro' },
      groups: ['g1'],
      trigger_automation: false,
    });
  });

  it('on 429 waits Retry-After seconds, then retries', async () => {
    const { client, calls, sleeps } = harness([
      reply(429, { message: 'Too many' }, { 'retry-after': '7' }),
      reply(200, { data: { id: 'abc' } }),
    ]);
    await client.upsertSubscriber({
      email: 'a@example.com',
      firstname: '',
      lastname: '',
      fields: {},
      groups: [],
    });
    expect(sleeps).toEqual([7000]);
    expect(calls).toHaveLength(2);
  });

  it('a 429 without Retry-After waits a default, and the wait is capped', async () => {
    const { client, sleeps } = harness([
      reply(429, {}),
      reply(429, {}, { 'retry-after': '99999' }),
      reply(200, { data: [], meta: { last_page: 1 } }),
    ]);
    await client.listSubscribers(1, 1000);
    expect(sleeps).toEqual([60_000, 120_000]);
  });

  it('gives up after the 429 retries and throws a retryable error', async () => {
    const { client, calls } = harness([
      reply(429, {}, { 'retry-after': '1' }),
      reply(429, {}, { 'retry-after': '1' }),
      reply(429, {}, { 'retry-after': '1' }),
      reply(429, {}, { 'retry-after': '1' }),
    ]);
    const err = await client.listSubscribers(1, 10).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SenderApiError);
    expect((err as SenderApiError).status).toBe(429);
    expect((err as SenderApiError).retryable).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it('a 422 is not retryable; a 503 is', async () => {
    const a = harness([reply(422, { message: 'bad' })]);
    const e1 = (await a.client
      .deleteSubscribers(['x@example.com'])
      .catch((e: unknown) => e)) as SenderApiError;
    expect(e1.retryable).toBe(false);
    const b = harness([reply(503, { message: 'down' })]);
    const e2 = (await b.client
      .deleteSubscribers(['x@example.com'])
      .catch((e: unknown) => e)) as SenderApiError;
    expect(e2.retryable).toBe(true);
  });

  it('never puts the token, or an email from the body, into an error or a log', async () => {
    const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { client } = harness([
      reply(422, {
        message: `ada@example.com is invalid for ${TOKEN}`,
      }),
    ]);
    const err = (await client
      .unsubscribe('ada@example.com')
      .catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain('ada@example.com');
    for (const call of log.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(TOKEN);
      expect(JSON.stringify(call)).not.toContain('ada@example.com');
    }
    log.mockRestore();
  });

  it('a network failure is retryable and token-free', async () => {
    const http: SenderHttp = {
      fetch: jest.fn(async () => {
        throw new Error(`connect ECONNRESET Bearer ${TOKEN}`);
      }) as unknown as typeof fetch,
      sleep: jest.fn(async () => undefined),
    };
    const client = new SenderClient({ token: TOKEN }, http);
    const err = (await client
      .listGroups(1)
      .catch((e: unknown) => e)) as SenderApiError;
    expect(err).toBeInstanceOf(SenderApiError);
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain(TOKEN);
  });

  it('unsubscribe PATCHes UNSUBSCRIBED by email; a missing subscriber is not_found', async () => {
    const { client, calls } = harness([reply(404, { message: 'nope' })]);
    await expect(client.unsubscribe('a+b@example.com')).resolves.toBe(
      'not_found',
    );
    expect(calls[0].url).toBe(
      `${SENDER_BASE_URL}/subscribers/${encodeURIComponent('a+b@example.com')}`,
    );
    expect(calls[0].init.method).toBe('PATCH');
    expect(JSON.parse(bodyOf(calls[0].init.body))).toEqual({
      subscriber_status: 'UNSUBSCRIBED',
      trigger_automation: false,
    });
  });

  it('deleteSubscribers sends the emails in the body', async () => {
    const { client, calls } = harness([reply(202, { success: true })]);
    await client.deleteSubscribers(['a@example.com']);
    expect(calls[0].init.method).toBe('DELETE');
    expect(JSON.parse(bodyOf(calls[0].init.body))).toEqual({
      subscribers: ['a@example.com'],
    });
  });

  it('listSubscribers uses the limit parameter and reads status.email', async () => {
    const { client, calls } = harness([
      reply(200, {
        data: [
          {
            email: 'A@Example.com',
            id: '1',
            status: { email: 'unsubscribed' },
          },
          { email: 'b@example.com', id: '2', status: { email: 'active' } },
        ],
        meta: { current_page: 2, last_page: 3, per_page: 1000 },
      }),
    ]);
    const page = await client.listSubscribers(2, 1000);
    expect(calls[0].url).toBe(
      `${SENDER_BASE_URL}/subscribers?page=2&limit=1000`,
    );
    expect(page).toEqual({
      items: [
        { email: 'a@example.com', status: 'unsubscribed' },
        { email: 'b@example.com', status: 'active' },
      ],
      lastPage: 3,
    });
  });

  it('with no token every call refuses without touching the network', async () => {
    const { client, http } = harness([], null);
    expect(client.enabled).toBe(false);
    await expect(client.listGroups(1)).rejects.toBeInstanceOf(
      SenderDisabledError,
    );
    expect(http.fetch).not.toHaveBeenCalled();
  });

  it('getSubscriberStatus reads status.email by id; a 404 is null', async () => {
    const { client, calls } = harness([
      reply(200, { data: { id: 'S1', status: { email: 'Unsubscribed' } } }),
      reply(404, { message: 'subscriber not found' }),
    ]);
    await expect(client.getSubscriberStatus('S1')).resolves.toBe(
      'unsubscribed',
    );
    await expect(client.getSubscriberStatus('S2')).resolves.toBeNull();
    expect(calls[0].url).toBe(`${SENDER_BASE_URL}/subscribers/S1`);
    expect(calls[0].init.method).toBe('GET');
  });

  it('deleteSubscribers accepts a 404 as already gone', async () => {
    const { client } = harness([reply(404, { message: 'nope' })]);
    await expect(
      client.deleteSubscribers(['gone@example.com']),
    ).resolves.toBeUndefined();
  });
});
