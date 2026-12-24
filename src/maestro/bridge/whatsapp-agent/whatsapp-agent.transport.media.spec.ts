import { InMemoryAgentCoordinationStore } from '../../../../test/fakes/agent-coordination.fake';
import { AgentApiError } from './agent-api.client';
import { AgentSendLimiter, limiterKey } from './agent-send-limiter';
import {
  WA_AGENT_MAX_MEDIA_PER_REPLY,
  WhatsAppAgentTransport,
  type AgentContext,
} from './whatsapp-agent.transport';

/**
 * Outbound media: each item is fetched (SSRF-guarded in production; a stub
 * here), uploaded with POST /media and sent as a real image/video message
 * with its title as caption -- at most WA_AGENT_MAX_MEDIA_PER_REPLY, the
 * rest and every failure as ONE text message of links.
 */
describe('WhatsAppAgentTransport.replier().sendMedia', () => {
  const ctx = {
    row: { id: 'row-1' },
    apiKey: 'k',
    to: 'user:1',
  } as unknown as AgentContext;

  function build(fetchMedia?: (url: string) => Promise<Response>) {
    let uploads = 0;
    const api = {
      sendText: jest.fn().mockResolvedValue({ messageId: 'wamid.t' }),
      markRead: jest.fn().mockResolvedValue(undefined),
      uploadMedia: jest.fn(() => Promise.resolve({ id: `media-${++uploads}` })),
      sendMedia: jest.fn().mockResolvedValue({ messageId: 'wamid.m' }),
    };
    const store = new InMemoryAgentCoordinationStore();
    const limiter = new AgentSendLimiter(store);
    const transport = new WhatsAppAgentTransport(
      {} as never,
      api as never,
      limiter,
      {} as never,
      {} as never,
    );
    transport.backoffMs = () => 1;
    transport.fetchMedia = jest.fn(
      fetchMedia ??
        (() =>
          Promise.resolve(
            new Response(Buffer.from('jpeg'), {
              headers: { 'content-type': 'image/jpeg' },
            }),
          )),
    );
    return { transport, api, store, limiter };
  }

  const items = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      url: `https://cdn.test/p${i + 1}.jpg`,
      title: `Photo ${i + 1}`,
    }));

  it('uploads then sends each as an image with its caption', async () => {
    const { transport, api } = build();
    await transport.replier(ctx).sendMedia(items(2));
    expect(api.uploadMedia).toHaveBeenCalledTimes(2);
    expect(api.uploadMedia).toHaveBeenCalledWith(
      'k',
      Buffer.from('jpeg'),
      'image/jpeg',
      'p1.jpg',
    );
    expect(api.sendMedia.mock.calls).toEqual([
      ['k', 'user:1', 'image', { id: 'media-1', caption: 'Photo 1' }],
      ['k', 'user:1', 'image', { id: 'media-2', caption: 'Photo 2' }],
    ]);
    expect(api.sendText).not.toHaveBeenCalled();
  });

  it(`caps real media at ${WA_AGENT_MAX_MEDIA_PER_REPLY}; the rest go as one message of links`, async () => {
    const { transport, api } = build();
    await transport.replier(ctx).sendMedia(items(5));
    expect(api.sendMedia).toHaveBeenCalledTimes(3);
    expect(transport.fetchMedia).toHaveBeenCalledTimes(3);
    expect(api.sendText).toHaveBeenCalledTimes(1);
    expect((api.sendText.mock.calls[0] as unknown[])[2]).toBe(
      'https://cdn.test/p4.jpg\nhttps://cdn.test/p5.jpg',
    );
  });

  it('an upload error falls back to the link; the others still go as media', async () => {
    const { transport, api } = build();
    api.uploadMedia.mockRejectedValueOnce(
      new AgentApiError('api', 400, 131053),
    );
    await transport.replier(ctx).sendMedia(items(2));
    expect(api.sendMedia).toHaveBeenCalledTimes(1);
    expect((api.sendText.mock.calls[0] as unknown[])[2]).toBe(
      'https://cdn.test/p1.jpg',
    );
  });

  it('a type WhatsApp cannot show (webp, html) or a failed fetch is a link, never uploaded', async () => {
    const replies: Array<() => Promise<Response>> = [
      () =>
        Promise.resolve(
          new Response('x', { headers: { 'content-type': 'image/webp' } }),
        ),
      () =>
        Promise.resolve(
          new Response('x', { headers: { 'content-type': 'text/html' } }),
        ),
      () => Promise.reject(new Error('refused: private address')),
    ];
    const { transport, api } = build(() => replies.shift()!());
    await transport.replier(ctx).sendMedia(items(3));
    expect(api.uploadMedia).not.toHaveBeenCalled();
    expect((api.sendText.mock.calls[0] as unknown[])[2]).toBe(
      'https://cdn.test/p1.jpg\nhttps://cdn.test/p2.jpg\nhttps://cdn.test/p3.jpg',
    );
  });

  it('an image over 5 MB is a link (WhatsApp would refuse it)', async () => {
    const { transport, api } = build(() =>
      Promise.resolve(
        new Response(Buffer.alloc(5 * 1024 * 1024 + 1), {
          headers: { 'content-type': 'image/png' },
        }),
      ),
    );
    await transport.replier(ctx).sendMedia(items(1));
    expect(api.uploadMedia).not.toHaveBeenCalled();
    expect(api.sendText).toHaveBeenCalledTimes(1);
  });

  it('an mp4 goes as a video', async () => {
    const { transport, api } = build(() =>
      Promise.resolve(
        new Response('v', { headers: { 'content-type': 'video/mp4' } }),
      ),
    );
    await transport.replier(ctx).sendMedia([{ url: 'https://cdn.test/c.mp4' }]);
    expect(api.sendMedia).toHaveBeenCalledWith('k', 'user:1', 'video', {
      id: 'media-1',
      caption: undefined,
    });
  });

  it.each([
    ['application/pdf', 'dec.pdf'],
    [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'dec.xlsx',
    ],
  ])(
    'an exported %s goes as a document named after the file',
    async (mime, name) => {
      const { transport, api } = build(() =>
        Promise.resolve(
          new Response('f', { headers: { 'content-type': mime } }),
        ),
      );
      const replier = transport.replier(ctx);
      await replier.sendMedia([
        { url: `https://cdn.test/maestro-exports/ws/id/${name}`, title: name },
      ]);
      expect(api.uploadMedia).toHaveBeenCalledWith(
        'k',
        Buffer.from('f'),
        mime,
        name,
      );
      expect(api.sendMedia).toHaveBeenCalledWith('k', 'user:1', 'document', {
        id: 'media-1',
        caption: name,
        filename: name,
      });
      expect(api.sendText).not.toHaveBeenCalled();
    },
  );

  it('an exported CSV (not a WhatsApp document type) goes as its link', async () => {
    const { transport, api } = build(() =>
      Promise.resolve(
        new Response('a,b', { headers: { 'content-type': 'text/csv' } }),
      ),
    );
    const replier = transport.replier(ctx);
    await replier.sendMedia([
      {
        url: 'https://cdn.test/maestro-exports/ws/id/dec.csv',
        title: 'dec.csv',
      },
    ]);
    expect(api.uploadMedia).not.toHaveBeenCalled();
    expect((api.sendText.mock.calls[0] as unknown[])[2]).toBe(
      'https://cdn.test/maestro-exports/ws/id/dec.csv',
    );
  });

  it('a full upload window never delays the reply: the file goes as a link', async () => {
    const { transport, api, limiter } = build();
    for (let i = 0; i < 12; i++) await limiter.tryMedia('row-1', 'post');
    await transport.replier(ctx).sendMedia(items(1));
    expect(api.uploadMedia).not.toHaveBeenCalled();
    expect((api.sendText.mock.calls[0] as unknown[])[2]).toBe(
      'https://cdn.test/p1.jpg',
    );
  });

  it('every upload takes a media-post slot and every send a messages slot', async () => {
    const { transport, store } = build();
    await transport.replier(ctx).sendMedia(items(4));
    expect(store.windows.get(limiterKey('media-post', 'row-1'))).toHaveLength(
      3,
    );
    // 3 media messages + 1 text message of links.
    expect(store.windows.get(limiterKey('messages', 'row-1'))).toHaveLength(4);
  });

  it('a send whose outcome is unknown (500) is not followed by the link too', async () => {
    const { transport, api } = build();
    api.sendMedia.mockRejectedValueOnce(new AgentApiError('api', 500, 2));
    await transport.replier(ctx).sendMedia(items(1));
    expect(api.sendMedia).toHaveBeenCalledTimes(1);
    expect(api.sendText).not.toHaveBeenCalled();
  });

  it('sending media stops the typing refresh', async () => {
    jest.useFakeTimers();
    try {
      const { transport, api } = build();
      const typing = transport.startTyping(ctx, 'wamid.in');
      await jest.advanceTimersByTimeAsync(0);
      await transport.replier(ctx, typing).sendMedia(items(1));
      await jest.advanceTimersByTimeAsync(60_000);
      expect(api.markRead).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
