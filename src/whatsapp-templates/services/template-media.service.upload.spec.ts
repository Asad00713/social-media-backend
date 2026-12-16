import type { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// No request may leave this spec. Graph goes through global fetch (spied
// below); sample downloads go through undici's fetch (fetchPublicMedia).
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { fetch as undiciFetch } from 'undici';
import { whatsappGraphBase } from '../../channels/services/meta-graph';
import { mediaItems } from '../../drizzle/schema/media-library.schema';
import { whatsappWabaStates } from '../../drizzle/schema/whatsapp-template-records.schema';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import {
  cardWith,
  carouselWith,
  specWith,
} from '../lib/__fixtures__/rules.fixtures';
import { TemplateGraphClient } from '../meta/template-graph.client';
import type { MediaRef, TemplateSpec } from '../types/template-spec.types';
import { MEDIA } from '../whatsapp-template-limits';
import { TemplateMediaService } from './template-media.service';

const WS = '11111111-1111-4111-8111-111111111111';
const WABA = '102290129340398';
const TOKEN = 'EAAG-channel-token';
const APP_ID = '1498206521956735';
const ITEM = '33333333-3333-4333-8333-333333333333';
const LIBRARY_URL =
  'https://res.cloudinary.com/demo/image/upload/v1/weekend-box.jpg';
const META_URL = 'https://scontent.whatsapp.net/v/t61.29466-34/latte.mp4?oh=1';

const undici = undiciFetch as unknown as jest.Mock;

/** A response body of `n` bytes. */
const bodyOf = (n: number, fill = 0) => new Uint8Array(n).fill(fill);

/** A drizzle stand-in: reads answer by table, writes are recorded. */
function fakeDb(opts: {
  tokenAppId?: string | null;
  library?: Record<string, unknown>[];
}) {
  const updates: {
    table: unknown;
    set: Record<string, unknown>;
    where: SQL;
  }[] = [];
  const db = {
    select: jest.fn(() => {
      let table: unknown;
      const chain = {
        from: (t: unknown) => {
          table = t;
          return chain;
        },
        where: () => chain,
        limit: () =>
          Promise.resolve(
            table === whatsappWabaStates
              ? opts.tokenAppId === undefined
                ? []
                : [{ tokenAppId: opts.tokenAppId }]
              : table === mediaItems
                ? (opts.library ?? [])
                : [],
          ),
      };
      return chain;
    }),
    update: jest.fn((table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: SQL) => {
          updates.push({ table, set, where });
          return Promise.resolve();
        },
      }),
    })),
  };
  return { db, updates };
}

function realR2() {
  const env: Record<string, string> = {
    CLOUDFLARE_R2_ACCOUNT_ID: 'acct',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
    CLOUDFLARE_R2_BUCKET: 'bucket',
    CLOUDFLARE_R2_PUBLIC_URL: 'https://pub.r2.dev',
  };
  return new CloudflareR2Service({
    get: (name: string, fallback?: string) => env[name] ?? fallback,
  } as unknown as ConfigService);
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

interface GraphCall {
  url: URL;
  init: RequestInit;
}

describe('TemplateMediaService (Resumable Upload)', () => {
  const BASE = whatsappGraphBase();
  const savedEnv = {
    id: process.env.META_APP_ID,
    secret: process.env.META_APP_SECRET,
  };
  let r2: CloudflareR2Service;
  let fetchSpy: jest.SpyInstance;
  let graphCalls: GraphCall[];
  /** Per-call overrides of the Graph answers, by step. */
  let answers: {
    debug?: () => Response;
    session?: (n: number) => Response;
    bytes?: (session: string) => Response;
  };

  const make = (opts: Parameters<typeof fakeDb>[0] = {}) => {
    const { db, updates } = fakeDb(opts);
    const service = new TemplateMediaService(
      db as never,
      r2,
      new TemplateGraphClient(),
    );
    return { service, db, updates };
  };

  const sessions = () =>
    graphCalls.filter((c) => c.url.pathname.endsWith('/uploads'));
  const debugCalls = () =>
    graphCalls.filter((c) => c.url.pathname.endsWith('/debug_token'));
  const byteCalls = () =>
    graphCalls.filter((c) => c.url.pathname.includes('/upload:'));

  async function uploadRef(
    name = 'weekend-box.jpg',
    contentType = 'image/jpeg',
  ): Promise<Extract<MediaRef, { source: 'upload' }>> {
    const { key, publicUrl } = await r2.createPresignedUpload({
      workspaceId: WS,
      userId: 'user-1',
      kind: 'wa-template-media',
      contentType,
      sizeBytes: 412_000,
      filename: name,
    });
    return {
      source: 'upload',
      r2Key: key,
      url: publicUrl,
      name,
      mimeType: contentType,
      sizeBytes: 412_000,
    };
  }

  const imageHeader = (sample: MediaRef): TemplateSpec =>
    specWith({
      header: { format: 'IMAGE', sample, whenSending: 'template_file' },
    });

  async function errorOf(p: Promise<unknown>) {
    try {
      await p;
    } catch (err) {
      const e = err as HttpException;
      return {
        status: e.getStatus(),
        body: e.getResponse() as { code: string },
      };
    }
    throw new Error('expected a throw');
  }

  beforeEach(() => {
    process.env.META_APP_ID = APP_ID;
    process.env.META_APP_SECRET = 'app-secret';
    r2 = realR2();
    graphCalls = [];
    answers = {};
    let sessionCount = 0;
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation((input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        graphCalls.push({ url, init: init ?? {} });
        if (!url.href.startsWith(BASE)) {
          return Promise.reject(new Error(`unexpected fetch ${url.origin}`));
        }
        if (url.pathname.endsWith('/debug_token')) {
          return Promise.resolve(
            answers.debug?.() ?? json({ data: { app_id: APP_ID } }),
          );
        }
        if (url.pathname.endsWith('/uploads')) {
          const n = sessionCount++;
          return Promise.resolve(
            answers.session?.(n) ?? json({ id: `upload:s${n}` }),
          );
        }
        const session = url.pathname.split('/').pop() ?? '';
        if (session.startsWith('upload:')) {
          const n = session.slice('upload:s'.length);
          return Promise.resolve(
            answers.bytes?.(session) ??
              json({ h: n === '0' ? '4::aW1hZ2U' : `h${n}` }),
          );
        }
        return Promise.reject(new Error(`unexpected Graph call ${url.href}`));
      });
    undici.mockReset();
    undici.mockRejectedValue(new Error('undici fetch is stubbed in this spec'));
  });

  afterEach(() => {
    process.env.META_APP_ID = savedEnv.id;
    process.env.META_APP_SECRET = savedEnv.secret;
    if (savedEnv.id === undefined) delete process.env.META_APP_ID;
    if (savedEnv.secret === undefined) delete process.env.META_APP_SECRET;
    jest.restoreAllMocks();
  });

  it('an upload sample: bytes from R2 at the image cap, a session with the file facts, then the bytes with OAuth', async () => {
    const { service } = make({ tokenAppId: APP_ID });
    const ref = await uploadRef();
    const bytes = Buffer.alloc(412_000, 7);
    jest.spyOn(r2, 'verifyObject').mockResolvedValue({
      exists: true,
      contentType: 'image/jpeg',
      contentLength: 412_000,
    });
    const getObject = jest.spyOn(r2, 'getObject').mockResolvedValue(bytes);

    const handles = await service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: imageHeader(ref),
    });

    expect(handles).toEqual({ header: '4::aW1hZ2U' });
    expect(getObject).toHaveBeenCalledWith(ref.r2Key, MEDIA.IMAGE.maxBytes);
    const [session] = sessions();
    expect(session.url.pathname).toBe(
      `${new URL(BASE).pathname}/${APP_ID}/uploads`,
    );
    expect(session.url.searchParams.get('file_name')).toBe('weekend-box.jpg');
    expect(session.url.searchParams.get('file_length')).toBe('412000');
    expect(session.url.searchParams.get('file_type')).toBe('image/jpeg');
    expect(session.url.searchParams.get('access_token')).toBe(TOKEN);
    expect(session.init.method).toBe('POST');
    const [upload] = byteCalls();
    expect(upload.url.pathname.endsWith('/upload:s0')).toBe(true);
    expect((upload.init.headers as Record<string, string>).Authorization).toBe(
      `OAuth ${TOKEN}`,
    );
    expect(upload.init.body).toBe(bytes);
    expect(debugCalls()).toHaveLength(0);
  });

  it('a meta sample: bytes by undici from Meta’s URL, capped, typed by the response', async () => {
    const { service } = make({ tokenAppId: APP_ID });
    undici.mockResolvedValue(
      new Response(bodyOf(2_000, 1), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      }),
    );

    const handles = await service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: specWith({
        header: {
          format: 'VIDEO',
          sample: { source: 'meta', url: META_URL },
          whenSending: 'template_file',
        },
      }),
    });

    expect(handles).toEqual({ header: '4::aW1hZ2U' });
    expect(undici).toHaveBeenCalledTimes(1);
    expect(undici.mock.calls[0][0]).toBe(META_URL);
    const [session] = sessions();
    expect(session.url.searchParams.get('file_name')).toBe('latte.mp4');
    expect(session.url.searchParams.get('file_type')).toBe('video/mp4');
    expect(session.url.searchParams.get('file_length')).toBe('2000');
  });

  it('a meta sample over the video cap never reaches Meta', async () => {
    const { service } = make({ tokenAppId: APP_ID });
    undici.mockResolvedValue(
      new Response('x', {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(MEDIA.VIDEO.maxBytes + 1),
        },
      }),
    );
    const { status, body } = await errorOf(
      service.uploadSamples({
        workspaceId: WS,
        wabaId: WABA,
        accessToken: TOKEN,
        spec: specWith({
          header: {
            format: 'VIDEO',
            sample: { source: 'meta', url: META_URL },
            whenSending: 'template_file',
          },
        }),
      }),
    );
    expect(status).toBe(422);
    expect(body).toMatchObject({
      code: 'MEDIA_TOO_LARGE',
      details: { maxBytes: MEDIA.VIDEO.maxBytes },
    });
    expect(sessions()).toHaveLength(0);
  });

  it('a meta sample whose body streams past the cap is MEDIA_TOO_LARGE too, not a failed upload', async () => {
    const { service } = make({ tokenAppId: APP_ID });
    undici.mockResolvedValue(
      new Response(bodyOf(MEDIA.IMAGE.maxBytes + 1), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      }),
    );
    const { status, body } = await errorOf(
      service.uploadSamples({
        workspaceId: WS,
        wabaId: WABA,
        accessToken: TOKEN,
        spec: imageHeader({ source: 'meta', url: META_URL }),
      }),
    );
    expect(status).toBe(422);
    expect(body).toMatchObject({
      code: 'MEDIA_TOO_LARGE',
      details: { maxBytes: MEDIA.IMAGE.maxBytes },
    });
    expect(sessions()).toHaveLength(0);
  });

  it('a library sample over the cap while it downloads is MEDIA_TOO_LARGE with the cap', async () => {
    const { service } = make({
      tokenAppId: APP_ID,
      library: [
        {
          name: 'weekend-box.jpg',
          fileUrl: LIBRARY_URL,
          mimeType: 'image/jpeg',
          // The row understates the file: only the download tells.
          fileSize: 1_000,
        },
      ],
    });
    undici.mockResolvedValue(
      new Response('x', {
        status: 200,
        headers: {
          'content-type': 'image/jpeg',
          'content-length': String(MEDIA.IMAGE.maxBytes + 1),
        },
      }),
    );
    const { status, body } = await errorOf(
      service.uploadSamples({
        workspaceId: WS,
        wabaId: WABA,
        accessToken: TOKEN,
        spec: imageHeader({
          source: 'library',
          mediaItemId: ITEM,
          url: LIBRARY_URL,
          name: 'weekend-box.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 1_000,
        }),
      }),
    );
    expect(status).toBe(422);
    expect(body).toMatchObject({
      code: 'MEDIA_TOO_LARGE',
      details: { maxBytes: MEDIA.IMAGE.maxBytes },
    });
    expect(sessions()).toHaveLength(0);
  });

  it('a meta sample of the wrong type is refused on download', async () => {
    const { service } = make({ tokenAppId: APP_ID });
    undici.mockResolvedValue(
      new Response(bodyOf(10), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      }),
    );
    const { status, body } = await errorOf(
      service.uploadSamples({
        workspaceId: WS,
        wabaId: WABA,
        accessToken: TOKEN,
        spec: imageHeader({ source: 'meta', url: META_URL }),
      }),
    );
    expect(status).toBe(422);
    expect(body.code).toBe('MEDIA_TYPE_NOT_ALLOWED');
    expect(sessions()).toHaveLength(0);
  });

  describe('a meta sample only comes from Meta’s media hosts', () => {
    /** A VIDEO header with a Meta sample, or (`onCard`) the same on card 1. */
    const videoHeader = (url: string, onCard?: 'card') =>
      onCard
        ? carouselWith([
            {
              ...cardWith(),
              header: {
                format: 'VIDEO',
                sample: { source: 'meta', url },
                whenSending: 'template_file',
              },
            },
          ])
        : specWith({
            header: {
              format: 'VIDEO',
              sample: { source: 'meta', url },
              whenSending: 'template_file',
            },
          });
    const refusedIssue = (path: string) => ({
      path,
      rule: 'header.sample',
      message: 'The file was refused. Pick an MP4 or 3GPP under 16 MB.',
    });
    const redirectTo = (location: string) =>
      new Response(null, { status: 302, headers: { location } });

    it('a URL off Meta’s hosts is a 422 on its path; nothing is fetched', async () => {
      const { service } = make({ tokenAppId: APP_ID });
      const err = await errorOf(
        service.uploadSamples({
          workspaceId: WS,
          wabaId: WABA,
          accessToken: TOKEN,
          spec: videoHeader('https://evil.example/latte.mp4'),
        }),
      );
      expect(err.status).toBe(422);
      expect(err.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { issues: [refusedIssue('header.sample')] },
      });
      expect(undici).not.toHaveBeenCalled();
      expect(graphCalls).toHaveLength(0);
    });

    it('a redirect from Meta’s host to another host is a 422; the other host is never asked', async () => {
      const { service } = make({ tokenAppId: APP_ID });
      undici.mockResolvedValueOnce(
        redirectTo('https://evil.example/latte.mp4'),
      );
      const err = await errorOf(
        service.uploadSamples({
          workspaceId: WS,
          wabaId: WABA,
          accessToken: TOKEN,
          spec: videoHeader(META_URL),
        }),
      );
      expect(err.status).toBe(422);
      expect(err.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { issues: [refusedIssue('header.sample')] },
      });
      expect((undici.mock.calls as [string][]).map((c) => c[0])).toEqual([
        META_URL,
      ]);
      expect(sessions()).toHaveLength(0);
    });

    it('a redirect off Meta’s hosts on a card is refused on the card’s path', async () => {
      const { service } = make({ tokenAppId: APP_ID });
      undici.mockResolvedValueOnce(
        redirectTo('http://169.254.169.254/latest/meta-data/'),
      );
      const err = await errorOf(
        service.uploadSamples({
          workspaceId: WS,
          wabaId: WABA,
          accessToken: TOKEN,
          spec: videoHeader(META_URL, 'card'),
        }),
      );
      expect(err.status).toBe(422);
      expect(err.body).toMatchObject({
        details: {
          issues: [refusedIssue('carousel.cards.0.header.sample')],
        },
      });
      expect(undici).toHaveBeenCalledTimes(1);
    });

    it('a redirect between Meta’s hosts is followed', async () => {
      const { service } = make({ tokenAppId: APP_ID });
      undici
        .mockResolvedValueOnce(
          redirectTo('https://mmg.whatsapp.net/v/t62/latte.mp4'),
        )
        .mockResolvedValueOnce(
          new Response(bodyOf(2_000, 1), {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          }),
        );
      const handles = await service.uploadSamples({
        workspaceId: WS,
        wabaId: WABA,
        accessToken: TOKEN,
        spec: videoHeader(META_URL),
      });
      expect(handles).toEqual({ header: '4::aW1hZ2U' });
      expect((undici.mock.calls as [string][]).map((c) => c[0])).toEqual([
        META_URL,
        'https://mmg.whatsapp.net/v/t62/latte.mp4',
      ]);
    });
  });

  it('a library sample still follows a redirect to any public host (no Meta allowlist)', async () => {
    const { service } = make({
      tokenAppId: APP_ID,
      library: [
        {
          name: 'weekend-box.jpg',
          fileUrl: LIBRARY_URL,
          mimeType: 'image/jpeg',
          fileSize: 412_000,
        },
      ],
    });
    undici
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://images.example.org/weekend-box.jpg' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(bodyOf(1_000), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        }),
      );
    const handles = await service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: imageHeader({
        source: 'library',
        mediaItemId: ITEM,
        url: LIBRARY_URL,
        name: 'weekend-box.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1_000,
      }),
    });
    expect(handles).toEqual({ header: '4::aW1hZ2U' });
    expect(undici).toHaveBeenCalledTimes(2);
  });

  it('a library sample: bytes by undici from media_items.file_url', async () => {
    const { service } = make({
      tokenAppId: APP_ID,
      library: [
        {
          name: 'weekend-box.jpg',
          fileUrl: LIBRARY_URL,
          mimeType: 'image/jpeg',
          fileSize: 412_000,
        },
      ],
    });
    undici.mockResolvedValue(
      new Response(bodyOf(412_000), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      }),
    );

    const handles = await service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: imageHeader({
        source: 'library',
        mediaItemId: ITEM,
        url: 'https://evil.example/claimed.jpg',
        name: 'claimed.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1,
      }),
    });

    expect(handles).toEqual({ header: '4::aW1hZ2U' });
    expect(undici.mock.calls[0][0]).toBe(LIBRARY_URL);
    expect(sessions()[0].url.searchParams.get('file_name')).toBe(
      'weekend-box.jpg',
    );
  });

  it('a library sample is typed by what came down, not by the row: a stored image/jpeg that downloads as webp is refused', async () => {
    const { service } = make({
      tokenAppId: APP_ID,
      library: [
        {
          name: 'weekend-box.jpg',
          fileUrl: LIBRARY_URL,
          mimeType: 'image/jpeg',
          fileSize: 10,
        },
      ],
    });
    undici.mockResolvedValue(
      new Response(bodyOf(10), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      }),
    );
    const { status, body } = await errorOf(
      service.uploadSamples({
        workspaceId: WS,
        wabaId: WABA,
        accessToken: TOKEN,
        spec: imageHeader({
          source: 'library',
          mediaItemId: ITEM,
          url: LIBRARY_URL,
          name: 'weekend-box.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 10,
        }),
      }),
    );
    expect(status).toBe(422);
    expect(body.code).toBe('MEDIA_TYPE_NOT_ALLOWED');
    expect(sessions()).toHaveLength(0);
  });

  it('a library sample’s session carries the downloaded type; the row’s is only the fallback for a download that names none', async () => {
    const row = {
      name: 'weekend-box.png',
      fileUrl: LIBRARY_URL,
      mimeType: 'image/jpeg',
      fileSize: 10,
    };
    const ref: MediaRef = {
      source: 'library',
      mediaItemId: ITEM,
      url: LIBRARY_URL,
      name: 'weekend-box.png',
      mimeType: 'image/jpeg',
      sizeBytes: 10,
    };

    const a = make({ tokenAppId: APP_ID, library: [row] });
    undici.mockResolvedValue(
      new Response(bodyOf(10), {
        status: 200,
        headers: { 'content-type': 'image/png; charset=binary' },
      }),
    );
    await a.service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: imageHeader(ref),
    });
    expect(sessions()[0].url.searchParams.get('file_type')).toBe('image/png');

    graphCalls.length = 0;
    const b = make({ tokenAppId: APP_ID, library: [row] });
    undici.mockResolvedValue(new Response(bodyOf(10), { status: 200 }));
    await b.service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: imageHeader(ref),
    });
    expect(sessions()[0].url.searchParams.get('file_type')).toBe('image/jpeg');
  });

  it('a carousel of 2 cards: two sessions, handles in card order', async () => {
    const { service } = make({ tokenAppId: APP_ID });
    const first = await uploadRef('a.jpg');
    const second = await uploadRef('b.png', 'image/png');
    jest.spyOn(r2, 'verifyObject').mockImplementation((key) =>
      Promise.resolve({
        exists: true,
        contentType: key === first.r2Key ? 'image/jpeg' : 'image/png',
        contentLength: 100,
      }),
    );
    jest
      .spyOn(r2, 'getObject')
      .mockImplementation((key) =>
        Promise.resolve(Buffer.from(key === first.r2Key ? 'first' : 'second')),
      );
    answers.bytes = (session) => json({ h: `h${session.slice(-1)}` });
    const card = (sample: MediaRef) => ({
      ...cardWith(),
      header: {
        format: 'IMAGE' as const,
        sample,
        whenSending: 'template_file' as const,
      },
    });

    const handles = await service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: carouselWith([card(first), card(second)]),
    });

    expect(handles).toEqual({ cards: ['h0', 'h1'] });
    expect(sessions()).toHaveLength(2);
    expect(sessions().map((s) => s.url.searchParams.get('file_name'))).toEqual([
      'a.jpg',
      'b.png',
    ]);
  });

  describe('token_app_id', () => {
    const run = (service: TemplateMediaService) =>
      service.tokenAppId(WS, WABA, TOKEN);

    it('when null: one debug_token call, then an UPDATE storing it', async () => {
      const { service, updates } = make({ tokenAppId: null });
      await expect(run(service)).resolves.toBe(APP_ID);
      expect(debugCalls()).toHaveLength(1);
      expect(debugCalls()[0].url.searchParams.get('input_token')).toBe(TOKEN);
      expect(updates).toHaveLength(1);
      expect(updates[0].table).toBe(whatsappWabaStates);
      expect(updates[0].set.tokenAppId).toBe(APP_ID);
      const { params } = new PgDialect().sqlToQuery(updates[0].where);
      expect(params).toEqual(expect.arrayContaining([WS, WABA]));
    });

    it('when set: no debug_token call and no write', async () => {
      const { service, updates } = make({ tokenAppId: APP_ID });
      await expect(run(service)).resolves.toBe(APP_ID);
      expect(debugCalls()).toHaveLength(0);
      expect(updates).toHaveLength(0);
    });

    it('debug_token without the app credentials is HEADER_UPLOAD_FAILED, no Graph call', async () => {
      delete process.env.META_APP_ID;
      delete process.env.META_APP_SECRET;
      const { service } = make({ tokenAppId: null });
      const { status, body } = await errorOf(run(service));
      expect(status).toBe(502);
      expect(body.code).toBe('HEADER_UPLOAD_FAILED');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('any failure is 502 HEADER_UPLOAD_FAILED', () => {
    const withUpload = async (tokenAppId: string | null = APP_ID) => {
      const made = make({ tokenAppId });
      const ref = await uploadRef();
      jest.spyOn(r2, 'verifyObject').mockResolvedValue({
        exists: true,
        contentType: 'image/jpeg',
        contentLength: 412_000,
      });
      const getObject = jest
        .spyOn(r2, 'getObject')
        .mockResolvedValue(Buffer.alloc(412_000));
      const run = () =>
        made.service.uploadSamples({
          workspaceId: WS,
          wabaId: WABA,
          accessToken: TOKEN,
          spec: imageHeader(ref),
        });
      return { ...made, run, getObject };
    };

    it('a session refused (400) also clears token_app_id', async () => {
      const { run, updates } = await withUpload();
      answers.session = () =>
        json({ error: { code: 100, message: 'Invalid parameter' } }, 400);
      const { status, body } = await errorOf(run());
      expect(status).toBe(502);
      expect(body.code).toBe('HEADER_UPLOAD_FAILED');
      expect(updates).toHaveLength(1);
      expect(updates[0].set).toMatchObject({ tokenAppId: null });
      expect(byteCalls()).toHaveLength(0);
    });

    it('the bytes refused (500) keeps token_app_id', async () => {
      const { run, updates } = await withUpload();
      answers.bytes = () => json({ error: { code: 1, message: 'oops' } }, 500);
      const { status, body } = await errorOf(run());
      expect(status).toBe(502);
      expect(body.code).toBe('HEADER_UPLOAD_FAILED');
      expect(updates).toHaveLength(0);
    });

    it('the R2 object missing at HEAD', async () => {
      const { run } = await withUpload();
      jest.spyOn(r2, 'verifyObject').mockResolvedValue({ exists: false });
      const { status, body } = await errorOf(run());
      expect(status).toBe(502);
      expect(body.code).toBe('HEADER_UPLOAD_FAILED');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('the R2 object gone by the time it is read', async () => {
      const { run, getObject } = await withUpload();
      getObject.mockResolvedValue(null);
      const { status, body } = await errorOf(run());
      expect(status).toBe(502);
      expect(body.code).toBe('HEADER_UPLOAD_FAILED');
      expect(sessions()).toHaveLength(0);
    });

    it('debug_token without the app credentials', async () => {
      delete process.env.META_APP_ID;
      const { run } = await withUpload(null);
      const { status, body } = await errorOf(run());
      expect(status).toBe(502);
      expect(body.code).toBe('HEADER_UPLOAD_FAILED');
      expect(sessions()).toHaveLength(0);
    });
  });

  it('samples the caller already resolved are not resolved again; their handles come back as usual', async () => {
    const { service } = make({ tokenAppId: APP_ID });
    const ref = await uploadRef();
    jest.spyOn(r2, 'verifyObject').mockResolvedValue({
      exists: true,
      contentType: 'image/jpeg',
      contentLength: 412_000,
    });
    jest.spyOn(r2, 'getObject').mockResolvedValue(Buffer.alloc(412_000, 7));
    const spec = imageHeader(ref);
    const resolved = await service.resolveSamples(WS, spec);
    const resolveSamples = jest.spyOn(service, 'resolveSamples');

    const handles = await service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec,
      resolved,
    });

    expect(resolveSamples).not.toHaveBeenCalled();
    expect(handles).toEqual({ header: '4::aW1hZ2U' });
    expect(sessions()).toHaveLength(1);
  });

  it('a spec with no media: {} and no HTTP call, no read', async () => {
    const { service, db } = make({ tokenAppId: null });
    await expect(
      service.uploadSamples({
        workspaceId: WS,
        wabaId: WABA,
        accessToken: TOKEN,
        spec: specWith({ header: { format: 'TEXT', text: 'Weekend box' } }),
      }),
    ).resolves.toEqual({});
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(undici).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('a media header with no sample yet is 422 on header.sample, before any call', async () => {
    const { service } = make({ tokenAppId: APP_ID });
    const res = service.uploadSamples({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: specWith({
        header: { format: 'IMAGE', sample: null, whenSending: 'ask' },
      }),
    });
    const { status, body } = await errorOf(res);
    expect(status).toBe(422);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
