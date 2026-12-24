import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { FakeAgentApi } from '../../../../test/fakes/whatsapp-agent-api.fake';
import { InMemoryAgentCoordinationStore } from '../../../../test/fakes/agent-coordination.fake';
import { encrypt } from '../../../common/utils/encryption.util';
import { AI_CREDITS_EXHAUSTED_CODE } from '../../../ai/services/ai-token.service';
import { MaestroBridgeProcessor } from './maestro-bridge.processor';
import { MaestroLaunch } from '../../maestro-launch';
import { WhatsAppAgentApiClient } from '../whatsapp-agent/agent-api.client';
import {
  AgentSendLimiter,
  limiterKey,
} from '../whatsapp-agent/agent-send-limiter';
import {
  WA_MEDIA_REPLIES,
  WhatsAppAgentMediaService,
  attachmentKindFor,
} from '../whatsapp-agent/agent-media.service';
import { WhatsAppAgentTransport } from '../whatsapp-agent/whatsapp-agent.transport';
import type { WhatsAppAgentJobData } from '../whatsapp-agent/agent-poller.supervisor';
import type { MaestroAttachment } from '../../maestro.types';

/**
 * Inbound media on the WhatsApp agent bridge, end to end against the fake
 * Agent API: GET /media -> download with the bearer -> digest check -> R2
 * -> the turn. Only R2, ElevenLabs, the credit meter and the plan lookup are
 * stubs (none of them may be called for real from a spec).
 */

const KEY = 'agent-key-media';
const CREATOR = 'user:50972923564215';
const MB = 1024 * 1024;

type BridgeJob = Parameters<MaestroBridgeProcessor['process']>[0];
const job = (data: WhatsAppAgentJobData) => ({ data }) as unknown as BridgeJob;

let seq = 0;

describe('MaestroBridgeProcessor: WhatsApp agent media', () => {
  const ORIGINAL_ENV = process.env;
  let fake: FakeAgentApi;

  beforeEach(async () => {
    process.env = { ...ORIGINAL_ENV, ENCRYPTION_KEY: 'b'.repeat(64) };
    fake = await new FakeAgentApi().start();
    fake.addAgent(KEY, { creator: CREATOR });
  });

  afterEach(async () => {
    await fake.stop();
    process.env = ORIGINAL_ENV;
  });

  /** An inbound media message whose bytes live in the fake. */
  function mediaJob(
    type: string,
    opts: {
      bytes?: Buffer;
      mime: string;
      caption?: string;
      filename?: string;
      voice?: boolean;
      /** Send this digest instead of the real one. */
      sha256?: string;
    },
  ): WhatsAppAgentJobData {
    seq += 1;
    const id = `media-${seq}`;
    const bytes = opts.bytes ?? Buffer.from(`bytes of ${id}`);
    const { sha256Base64 } = fake.addMedia(id, bytes, opts.mime);
    return {
      channel: 'whatsapp-agent',
      agentRowId: 'row-1',
      profileName: 'Asad',
      message: {
        from: CREATOR,
        id: `wamid.in.${seq}`,
        timestamp: String(Math.floor(Date.now() / 1000)),
        type,
        [type]: {
          id,
          mime_type: opts.mime,
          sha256: opts.sha256 ?? sha256Base64,
          ...(opts.caption ? { caption: opts.caption } : {}),
          ...(opts.filename ? { filename: opts.filename } : {}),
          ...(opts.voice ? { voice: true } : {}),
        },
      },
    };
  }

  function build(opts: { plan?: string; pending?: unknown } = {}) {
    const env: Record<string, string | undefined> = { MAESTRO_ENABLED: 'true' };
    const config = { get: (k: string) => env[k] } as unknown as ConfigService;
    const link = {
      id: 'link-wa',
      userId: 'user-1',
      channel: 'whatsapp',
      externalId: 'wa-agent:row-1',
      defaultWorkspaceId: 'ws-1',
      metadata: (opts.pending ? { pending: opts.pending } : {}) as Record<
        string,
        unknown
      >,
    };
    const row = {
      id: 'row-1',
      linkId: 'link-wa',
      userId: 'user-1',
      apiKeyEncrypted: encrypt(KEY),
      status: 'active',
    };
    const repo = {
      findById: jest.fn(() => Promise.resolve(row)),
      recordInbound: jest.fn(() => Promise.resolve({ firstHello: false })),
    };
    const links = {
      findLink: jest.fn().mockResolvedValue(link),
      getThread: jest.fn().mockResolvedValue(null),
      touchThread: jest.fn(),
      setThreadConversation: jest.fn().mockResolvedValue(undefined),
      setPending: jest.fn((_id: string, p: unknown) => {
        link.metadata = p ? { pending: p } : {};
        return Promise.resolve();
      }),
      resetThread: jest.fn(),
      setDefaultWorkspace: jest.fn(),
      verifyLinkToken: jest.fn(),
      upsertLink: jest.fn(),
    };
    const maestro = {
      createConversation: jest.fn().mockResolvedValue({ id: 'conv-1' }),
      runHeadlessTurn: jest.fn().mockResolvedValue({ text: 'agent answer' }),
    };
    const users = {
      findOne: jest.fn().mockResolvedValue({ id: 'user-1', email: 'a@x.test' }),
    };
    let stored = 0;
    const r2 = {
      uploadBuffer: jest.fn(
        (i: { kind: string; buffer: Buffer; contentType: string }) =>
          Promise.resolve({
            key: `k${++stored}`,
            publicUrl: `https://r2.test/${i.kind}/${stored}`,
          }),
      ),
    };
    const stt = {
      isReady: jest.fn(() => true),
      transcribe: jest.fn().mockResolvedValue({
        text: 'schedule my post for tomorrow',
        language: 'en',
        durationSeconds: 3.5,
        words: [],
      }),
    };
    const tokens = {
      executeWithTokens: jest.fn(
        async (
          _ws: string,
          _u: string,
          _op: string,
          _p: unknown,
          _s: string,
          fn: () => Promise<{ result: unknown }>,
        ) => ({ result: (await fn()).result, usage: {} }),
      ),
    };
    const subscriptions = {
      findByWorkspaceId: jest
        .fn()
        .mockResolvedValue({ planCode: opts.plan ?? 'PRO' }),
    };
    const store = new InMemoryAgentCoordinationStore();
    const limiter = new AgentSendLimiter(store);
    const api = new WhatsAppAgentApiClient({ baseUrl: fake.baseUrl });
    const media = new WhatsAppAgentMediaService(
      api,
      limiter,
      r2 as never,
      stt as never,
      tokens as never,
      subscriptions as never,
    );
    const transport = new WhatsAppAgentTransport(
      repo as never,
      api,
      limiter,
      links as never,
      users as never,
      media,
    );
    transport.backoffMs = () => 5;
    const processor = new MaestroBridgeProcessor(
      links as never,
      maestro as never,
      { forToken: jest.fn() } as never,
      { sendText: jest.fn() } as never,
      { findAllByUser: jest.fn() } as never,
      { emit: jest.fn() } as never,
      config,
      new MaestroLaunch(config),
      users as never,
      transport,
    );
    return {
      processor,
      maestro,
      links,
      link,
      r2,
      stt,
      tokens,
      subscriptions,
      store,
      transport,
    };
  }

  const sent = () => fake.sentTo(KEY).map((s) => s.body);
  type TurnArgs = {
    message: string;
    attachments?: MaestroAttachment[];
    voiceNote?: unknown;
    sourceChannel: string;
  };
  const turnOf = (t: ReturnType<typeof build>): TurnArgs =>
    (t.maestro.runHeadlessTurn.mock.calls[0] as [TurnArgs])[0];

  it('a photo with a caption: the caption is the text, the photo an image attachment', async () => {
    const t = build();
    const bytes = Buffer.from('jpeg!');
    await t.processor.process(
      job(
        mediaJob('image', { bytes, mime: 'image/jpeg', caption: 'post this' }),
      ),
    );
    expect(t.maestro.runHeadlessTurn).toHaveBeenCalledTimes(1);
    const turn = turnOf(t);
    expect(turn.message).toBe('post this');
    expect(turn.sourceChannel).toBe('whatsapp');
    expect(turn.attachments).toEqual([
      {
        url: 'https://r2.test/image/1',
        mediaType: 'image/jpeg',
        kind: 'image',
        name: 'whatsapp-image.jpg',
        size: bytes.length,
      },
    ]);
    // Stored in the linked workspace, the bytes WhatsApp sent.
    expect(t.r2.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'image',
        workspaceId: 'ws-1',
        buffer: bytes,
        contentType: 'image/jpeg',
      }),
    );
    expect(sent()).toEqual(['agent answer']);
  });

  it('a photo with no caption gets a neutral prompt', async () => {
    const t = build();
    await t.processor.process(job(mediaJob('image', { mime: 'image/png' })));
    expect(turnOf(t).message).toBe('(sent an image)');
  });

  it('a PDF document is a pdf attachment under its own filename', async () => {
    const t = build();
    await t.processor.process(
      job(
        mediaJob('document', {
          mime: 'application/pdf',
          filename: 'invoice.pdf',
        }),
      ),
    );
    const att = turnOf(t).attachments![0];
    expect(att).toMatchObject({
      kind: 'pdf',
      name: 'invoice.pdf',
      mediaType: 'application/pdf',
    });
    // Same R2 prefix as a web-chat PDF.
    expect(t.r2.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'file' }),
    );
    expect(turnOf(t).message).toBe('(sent a file "invoice.pdf")');
  });

  it.each([
    ['video', 'video/mp4', 'video', 'video', '(sent a video)'],
    ['audio', 'audio/mpeg', 'audio', 'audio', '(sent an audio file)'],
    ['sticker', 'image/webp', 'file', 'file', '(sent a sticker)'],
    [
      'document',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'file',
      'file',
      '(sent a file "whatsapp-document")',
    ],
  ])(
    'a %s (%s) is stored and attached as kind %s',
    async (type, mime, kind, r2Kind, text) => {
      const t = build();
      await t.processor.process(job(mediaJob(type, { mime })));
      const turn = turnOf(t);
      expect(turn.attachments?.[0].kind).toBe(kind);
      expect(turn.message).toBe(text);
      expect(t.r2.uploadBuffer).toHaveBeenCalledWith(
        expect.objectContaining({ kind: r2Kind }),
      );
      expect(t.stt.transcribe).not.toHaveBeenCalled();
    },
  );

  it("an image over Maestro's 4 MB image cap is stored as a file, not an image block", async () => {
    const t = build();
    await t.processor.process(
      job(
        mediaJob('image', {
          bytes: Buffer.alloc(4 * MB + 1, 7),
          mime: 'image/jpeg',
        }),
      ),
    );
    expect(turnOf(t).attachments?.[0].kind).toBe('file');
  });

  it('kind caps: image <= 4 MB, PDF <= 15 MB, an image sent as a document is still an image', () => {
    expect(attachmentKindFor('image', 'image/jpeg', 4 * MB)).toBe('image');
    expect(attachmentKindFor('image', 'image/jpeg', 4 * MB + 1)).toBe('file');
    expect(attachmentKindFor('document', 'application/pdf', 15 * MB)).toBe(
      'pdf',
    );
    expect(attachmentKindFor('document', 'application/pdf', 15 * MB + 1)).toBe(
      'file',
    );
    expect(attachmentKindFor('document', 'image/png', 100)).toBe('image');
    expect(attachmentKindFor('document', 'text/plain', 100)).toBe('file');
    expect(attachmentKindFor('sticker', 'image/webp', 100)).toBe('file');
  });

  it('bytes that do not match the digest are refused with a message, no turn, nothing stored', async () => {
    const t = build();
    await t.processor.process(
      job(
        mediaJob('image', {
          mime: 'image/jpeg',
          sha256: Buffer.alloc(32).toString('base64'),
        }),
      ),
    );
    expect(sent()).toEqual([WA_MEDIA_REPLIES.CORRUPT]);
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
    expect(t.r2.uploadBuffer).not.toHaveBeenCalled();
  });

  it('a media id WhatsApp no longer has: a message, no turn', async () => {
    const t = build();
    const j = mediaJob('image', { mime: 'image/jpeg' });
    fake.media.clear();
    await t.processor.process(job(j));
    expect(sent()).toEqual([WA_MEDIA_REPLIES.DOWNLOAD_FAILED]);
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
  });

  it('a failed R2 store: a message, no turn', async () => {
    const t = build();
    t.r2.uploadBuffer.mockRejectedValueOnce(new Error('r2 down'));
    await t.processor.process(job(mediaJob('video', { mime: 'video/mp4' })));
    expect(sent()).toEqual([WA_MEDIA_REPLIES.STORE_FAILED]);
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
  });

  it('a voice note is transcribed and the transcript is the turn, metered as speech_to_text', async () => {
    const t = build();
    const bytes = Buffer.from('ogg opus');
    await t.processor.process(
      job(
        mediaJob('audio', {
          bytes,
          mime: 'audio/ogg; codecs=opus',
          voice: true,
        }),
      ),
    );
    expect(t.stt.transcribe).toHaveBeenCalledWith(
      bytes,
      'voice-note.ogg',
      'audio/ogg',
    );
    expect(t.tokens.executeWithTokens).toHaveBeenCalledWith(
      'ws-1',
      'user-1',
      'speech_to_text',
      undefined,
      'WhatsApp voice note',
      expect.any(Function),
    );
    const turn = turnOf(t);
    expect(turn.message).toBe('schedule my post for tomorrow');
    expect(turn.attachments).toBeUndefined();
    expect(turn.voiceNote).toEqual({
      url: 'https://r2.test/voice/1',
      mediaType: 'audio/ogg',
      size: bytes.length,
      durationSeconds: 3.5,
      language: 'en',
    });
  });

  it('a voice note STT failure: the "couldn\'t hear" line and no turn', async () => {
    const t = build();
    t.stt.transcribe.mockRejectedValueOnce(
      new BadRequestException('Transcription failed: HTTP 500'),
    );
    await t.processor.process(
      job(mediaJob('audio', { mime: 'audio/ogg', voice: true })),
    );
    expect(sent()).toEqual([WA_MEDIA_REPLIES.VOICE_FAILED]);
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
  });

  it('an empty transcript (silence) is a failure too', async () => {
    const t = build();
    t.stt.transcribe.mockResolvedValueOnce({ text: '  ', words: [] });
    await t.processor.process(
      job(mediaJob('audio', { mime: 'audio/ogg', voice: true })),
    );
    expect(sent()).toEqual([WA_MEDIA_REPLIES.VOICE_FAILED]);
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
  });

  it('out of AI credits: says so, no transcript, no turn', async () => {
    const t = build();
    t.tokens.executeWithTokens.mockRejectedValueOnce(
      new BadRequestException({
        statusCode: 400,
        code: AI_CREDITS_EXHAUSTED_CODE,
        message: 'You have no AI credits left this month.',
      }),
    );
    await t.processor.process(
      job(mediaJob('audio', { mime: 'audio/ogg', voice: true })),
    );
    expect(sent()).toEqual([
      "You have no AI credits left this month. I couldn't transcribe that voice note — please type it.",
    ]);
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
  });

  it('a Free plan (no media:video-edit) never reaches ElevenLabs', async () => {
    const t = build({ plan: 'FREE' });
    await t.processor.process(
      job(mediaJob('audio', { mime: 'audio/ogg', voice: true })),
    );
    expect(sent()).toEqual([WA_MEDIA_REPLIES.VOICE_PLAN]);
    expect(t.stt.transcribe).not.toHaveBeenCalled();
    expect(t.tokens.executeWithTokens).not.toHaveBeenCalled();
  });

  it('a plan lookup that throws lets the voice note through (as PlanFeatureGuard)', async () => {
    const t = build();
    t.subscriptions.findByWorkspaceId.mockRejectedValueOnce(new Error('db'));
    await t.processor.process(
      job(mediaJob('audio', { mime: 'audio/ogg', voice: true })),
    );
    expect(t.maestro.runHeadlessTurn).toHaveBeenCalledTimes(1);
  });

  it('a non-voice audio file is never transcribed', async () => {
    const t = build();
    await t.processor.process(job(mediaJob('audio', { mime: 'audio/ogg' })));
    expect(t.stt.transcribe).not.toHaveBeenCalled();
    expect(turnOf(t).attachments?.[0].kind).toBe('audio');
  });

  it('a file never answers a pending choice: the choice goes stale and a turn runs', async () => {
    const t = build({
      pending: {
        kind: 'approval',
        items: ['Yes', 'No'],
        labels: ['Yes', 'No'],
        messageId: 'm-1',
        conversationId: 'conv-1',
        yesLabel: 'Yes',
        approval: 'typed-yes',
      },
    });
    t.stt.transcribe.mockResolvedValueOnce({ text: 'yes', words: [] });
    await t.processor.process(
      job(mediaJob('audio', { mime: 'audio/ogg', voice: true })),
    );
    expect(t.links.setPending).toHaveBeenCalledWith('link-wa', null);
    const turn = (
      t.maestro.runHeadlessTurn.mock.calls[0] as [{ approval?: unknown }]
    )[0];
    expect(turn.approval).toBeUndefined();
  });

  it('marks the media message read with typing, and every API call took its own slot', async () => {
    const t = build();
    const j = mediaJob('image', { mime: 'image/jpeg' });
    await t.processor.process(job(j));
    expect(fake.agents.get(KEY)?.statuses).toContainEqual({
      messageId: j.message.id,
      typing: true,
    });
    const w = (b: Parameters<typeof limiterKey>[0]) =>
      t.store.windows.get(limiterKey(b, 'row-1'))?.length ?? 0;
    expect(w('media-get')).toBe(1);
    expect(w('statuses')).toBeGreaterThanOrEqual(1);
    expect(w('messages')).toBe(1);
  });

  it('outbound: the answer media go as real images through POST /media, capped at 3', async () => {
    const t = build();
    t.maestro.runHeadlessTurn.mockResolvedValue({
      text: 'Here are 4',
      media: [1, 2, 3, 4].map((i) => ({
        url: `https://cdn.test/${i}.jpg`,
        title: `Pic ${i}`,
      })),
    });
    t.transport.fetchMedia = () =>
      Promise.resolve(
        new Response(Buffer.from('jpg'), {
          headers: { 'content-type': 'image/jpeg' },
        }),
      );
    await t.processor.process(
      job(mediaJob('image', { mime: 'image/jpeg', caption: 'like this' })),
    );
    expect(fake.uploads).toHaveLength(3);
    const media = fake.agents.get(KEY)!.mediaSent;
    expect(media.map((m) => [m.type, m.media.caption])).toEqual([
      ['image', 'Pic 1'],
      ['image', 'Pic 2'],
      ['image', 'Pic 3'],
    ]);
    expect(sent()).toEqual(['Here are 4', 'https://cdn.test/4.jpg']);
  });
});
