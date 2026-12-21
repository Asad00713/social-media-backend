import { TelegramService } from './telegram.service';

describe('TelegramService.forToken', () => {
  const svc = new TelegramService({ get: () => '' } as any);

  it('builds an API client bound to the given token', () => {
    const client = svc.forToken('123:ABC');
    expect(client).toBeDefined();
    expect(typeof client.sendMessage).toBe('function');
    expect(typeof client.deleteWebhook).toBe('function');
    expect(typeof client.getWebhookInfo).toBe('function');
  });

  it('getMe POSTs to the token-specific base url', async () => {
    const client = svc.forToken('TOKEN_A');
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { id: 1, is_bot: true, first_name: 'Bot' },
        }),
        { status: 200 },
      ),
    );
    await client.getMe();
    expect(spy).toHaveBeenCalledWith(
      'https://api.telegram.org/botTOKEN_A/getMe',
      expect.objectContaining({ method: 'POST' }),
    );
    spy.mockRestore();
  });

  it('resolveEntities replaces text_mention with @first_name', () => {
    const client = svc.forToken('T');
    const out = client.resolveEntities('hi bob', [
      {
        type: 'text_mention',
        offset: 3,
        length: 3,
        user: { id: 9, is_bot: false, first_name: 'Bob' },
      } as any,
    ]);
    expect(out).toBe('hi @Bob');
  });
});

describe('TelegramClient uploads as replies', () => {
  const svc = new TelegramService({ get: () => '' } as any);
  afterEach(() => jest.restoreAllMocks());

  const ok = () =>
    new Response(
      JSON.stringify({ ok: true, result: { message_id: 2, date: 1 } }),
      { status: 200 },
    );

  it.each([
    'sendPhoto',
    'sendVoice',
    'sendAudio',
    'sendVideo',
    'sendDocument',
  ] as const)(
    '%s replies, and still sends if the parent is gone',
    async (method) => {
      const spy = jest.spyOn(global, 'fetch').mockResolvedValue(ok());
      await svc
        .forToken('T')
        [
          method
        ]('42', Buffer.from('x'), 'a.bin', 'application/octet-stream', undefined, {
          replyToMessageId: 55,
        });
      const form = (spy.mock.calls[0][1] as RequestInit).body as FormData;
      // reply_parameters is a JSON-serialized field in a multipart body.
      expect(JSON.parse(form.get('reply_parameters') as string)).toEqual({
        message_id: 55,
        allow_sending_without_reply: true,
      });
      expect(form.get('reply_to_message_id')).toBeNull();
    },
  );

  it('an upload without a reply sends no reply field', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(ok());
    await svc
      .forToken('T')
      .sendPhoto('42', Buffer.from('x'), 'a.jpg', 'image/jpeg');
    const form = (spy.mock.calls[0][1] as RequestInit).body as FormData;
    expect(form.get('reply_to_message_id')).toBeNull();
    expect(form.get('reply_parameters')).toBeNull();
  });
});

describe('TelegramClient.sendMessage as a reply', () => {
  const svc = new TelegramService({ get: () => '' } as any);
  afterEach(() => jest.restoreAllMocks());

  const sent = (
    spy: jest.SpyInstance<Promise<Response>, [RequestInfo | URL, RequestInit?]>,
  ) => JSON.parse(spy.mock.calls[0][1]?.body as string) as unknown;

  const ok = () =>
    new Response(
      JSON.stringify({ ok: true, result: { message_id: 2, date: 1 } }),
      { status: 200 },
    );

  it('answers the message, and sends without the quote if it is gone', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(ok());
    await svc.forToken('T').sendMessage('42', 'hi', { replyToMessageId: 55 });
    expect(sent(spy)).toEqual({
      chat_id: '42',
      text: 'hi',
      reply_parameters: { message_id: 55, allow_sending_without_reply: true },
    });
  });

  it('a plain message sends no reply field', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(ok());
    await svc.forToken('T').sendMessage('42', 'hi');
    expect(sent(spy)).toEqual({ chat_id: '42', text: 'hi' });
  });
});
