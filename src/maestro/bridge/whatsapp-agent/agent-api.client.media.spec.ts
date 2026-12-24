import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { FakeAgentApi } from '../../../../test/fakes/whatsapp-agent-api.fake';
import {
  AgentMediaError,
  WhatsAppAgentApiClient,
  isAllowedMediaHost,
} from './agent-api.client';

const KEY = 'wa-agent-secret-KEY-media';

describe('WhatsAppAgentApiClient media (against the fake Agent API)', () => {
  let fake: FakeAgentApi;
  let client: WhatsAppAgentApiClient;

  beforeEach(async () => {
    fake = await new FakeAgentApi().start();
    fake.addAgent(KEY);
    client = new WhatsAppAgentApiClient({ baseUrl: fake.baseUrl });
  });
  afterEach(() => fake.stop());

  it('getMediaMeta reads url, type, hex digest and size', async () => {
    const bytes = Buffer.from('jpeg-bytes');
    const { sha256Hex } = fake.addMedia('m-1', bytes, 'image/jpeg');
    const meta = await client.getMediaMeta(KEY, 'm-1');
    expect(meta).toEqual({
      id: 'm-1',
      url: `${fake.baseUrl}/media/m-1/content`,
      mimeType: 'image/jpeg',
      sha256Hex,
      fileSize: bytes.length,
    });
    expect(fake.requests.at(-1)?.key).toBe(KEY);
  });

  it('downloads with the bearer and accepts the inbound Base64 digest', async () => {
    const bytes = Buffer.from('a voice note');
    const { sha256Base64 } = fake.addMedia('m-2', bytes, 'audio/ogg');
    const meta = await client.getMediaMeta(KEY, 'm-2');
    const got = await client.downloadMedia(KEY, meta.url, {
      maxBytes: 1024,
      sha256Base64,
    });
    expect(got.buffer.equals(bytes)).toBe(true);
    expect(got.contentType).toBe('audio/ogg');
    const content = fake.requests.filter((r) => r.route === 'media-content');
    expect(content.map((r) => r.key)).toEqual([KEY]);
  });

  it('a Base64 digest that does not match is sha_mismatch', async () => {
    fake.addMedia('m-3', Buffer.from('real'), 'image/png');
    const { sha256Base64: other } = fake.addMedia(
      'x',
      Buffer.from('other'),
      'image/png',
    );
    const meta = await client.getMediaMeta(KEY, 'm-3');
    const err: unknown = await client
      .downloadMedia(KEY, meta.url, { maxBytes: 1024, sha256Base64: other })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentMediaError);
    expect((err as AgentMediaError).reason).toBe('sha_mismatch');
  });

  it('without a Base64 digest, the hex one from GET /media is checked', async () => {
    fake.addMedia('m-4', Buffer.from('bytes'), 'image/png');
    const meta = await client.getMediaMeta(KEY, 'm-4');
    await expect(
      client.downloadMedia(KEY, meta.url, {
        maxBytes: 1024,
        sha256Hex: meta.sha256Hex,
      }),
    ).resolves.toBeDefined();
    await expect(
      client.downloadMedia(KEY, meta.url, {
        maxBytes: 1024,
        sha256Hex: '00'.repeat(32),
      }),
    ).rejects.toMatchObject({ reason: 'sha_mismatch' });
  });

  it('a body over the cap is too_large', async () => {
    fake.addMedia('m-5', Buffer.alloc(2048, 1), 'video/mp4');
    const meta = await client.getMediaMeta(KEY, 'm-5');
    await expect(
      client.downloadMedia(KEY, meta.url, { maxBytes: 2047 }),
    ).rejects.toMatchObject({ reason: 'too_large' });
    await expect(
      client.downloadMedia(KEY, meta.url, { maxBytes: 2048 }),
    ).resolves.toBeDefined();
  });

  it('never sends the key to a host that is not Meta or the API itself', async () => {
    let sawAuth: string | undefined = 'not called';
    const other: Server = createServer((req, res) => {
      sawAuth = req.headers.authorization;
      res.end('x');
    });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const { port } = other.address() as AddressInfo;
    try {
      // Same IP, different port: a different origin.
      await expect(
        client.downloadMedia(KEY, `http://127.0.0.1:${port}/steal`, {
          maxBytes: 10,
        }),
      ).rejects.toMatchObject({ reason: 'host_refused' });
      expect(sawAuth).toBe('not called');
    } finally {
      other.closeAllConnections();
      await new Promise<void>((r) => other.close(() => r()));
    }
  });

  it('uploadMedia posts multipart messaging_product + type + file and returns the id', async () => {
    const bytes = Buffer.from('png!');
    const { id } = await client.uploadMedia(KEY, bytes, 'image/png', 'a.png');
    expect(fake.uploads).toHaveLength(1);
    expect(fake.uploads[0]).toMatchObject({
      id,
      key: KEY,
      mime: 'image/png',
      filename: 'a.png',
    });
    expect(fake.uploads[0].bytes.equals(bytes)).toBe(true);
  });

  it('sendMedia sends {id, caption} and cuts a caption to 1024', async () => {
    const { id } = await client.uploadMedia(
      KEY,
      Buffer.from('p'),
      'image/png',
      'a.png',
    );
    const agent = fake.agents.get(KEY)!;
    await client.sendMedia(KEY, agent.creator, 'image', {
      id,
      caption: 'c'.repeat(2000),
    });
    const [m] = agent.mediaSent;
    expect(m.type).toBe('image');
    expect(m.media.id).toBe(id);
    expect(String(m.media.caption)).toHaveLength(1024);
  });

  it('drops a caption where WhatsApp has none and sends filename on a document only', async () => {
    const { id } = await client.uploadMedia(
      KEY,
      Buffer.from('a'),
      'audio/mpeg',
      'a.mp3',
    );
    const agent = fake.agents.get(KEY)!;
    await client.sendMedia(KEY, agent.creator, 'audio', {
      id,
      caption: 'x',
      filename: 'a.mp3',
    });
    await client.sendMedia(KEY, agent.creator, 'document', {
      id,
      caption: 'x',
      filename: 'r.pdf',
    });
    expect(agent.mediaSent[0].media).toEqual({ id });
    expect(agent.mediaSent[1].media).toEqual({
      id,
      caption: 'x',
      filename: 'r.pdf',
    });
  });
});

describe('isAllowedMediaHost', () => {
  it.each([
    ['https://lookaside.fbsbx.com/agent/v1/media/x/content', true],
    ['https://mmg.whatsapp.net/x', true],
    ['https://scontent.xx.fbcdn.net/x', true],
    ['http://lookaside.fbsbx.com/x', false],
    ['https://fbsbx.com.evil.test/x', false],
    ['https://evilfbsbx.com/x', false],
    ['https://169.254.169.254/latest', false],
  ])('%s -> %s', (url, ok) => {
    expect(isAllowedMediaHost(new URL(url))).toBe(ok);
  });
});
