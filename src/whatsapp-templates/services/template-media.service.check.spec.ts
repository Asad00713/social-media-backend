import type { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// No request may leave this spec: both fetches are stubbed.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { fetch as undiciFetch } from 'undici';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import { formatBytes } from '../lib/format-bytes';
import type { MediaRef } from '../types/template-spec.types';
import { MEDIA } from '../whatsapp-template-limits';
import { TemplateMediaService } from './template-media.service';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const ITEM = '33333333-3333-4333-8333-333333333333';

const undici = undiciFetch as unknown as jest.Mock;

function fakeDb(rows: unknown[] = []) {
  let where: SQL | undefined;
  const chain = {
    select: jest.fn(() => chain),
    from: jest.fn(() => chain),
    where: jest.fn((w: SQL) => {
      where = w;
      return chain;
    }),
    limit: jest.fn(() => Promise.resolve(rows)),
  };
  return {
    db: chain,
    /** The WHERE the service sent, as SQL text and params. */
    whereSql: () => new PgDialect().sqlToQuery(where as SQL),
  };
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

async function errorOf(p: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (err) {
    const e = err as HttpException;
    return {
      status: e.getStatus(),
      body: e.getResponse() as {
        code: string;
        message: string;
        details?: Record<string, any>;
      },
    };
  }
  throw new Error('expected a throw');
}

describe('TemplateMediaService (checks)', () => {
  let r2: CloudflareR2Service;
  let verify: jest.SpyInstance;

  const make = (rows: unknown[] = []) => {
    const db = fakeDb(rows);
    return {
      service: new TemplateMediaService(db.db as never, r2, {} as never),
      ...db,
    };
  };

  beforeEach(() => {
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('global fetch is stubbed in this spec'));
    undici.mockClear();
    r2 = realR2();
    verify = jest.spyOn(r2, 'verifyObject');
  });
  afterEach(() => jest.restoreAllMocks());

  describe('formatBytes', () => {
    it('is SI, one decimal, .0 dropped', () => {
      expect(formatBytes(412_000)).toBe('412 kB');
      expect(formatBytes(8_400_000)).toBe('8.4 MB');
      expect(formatBytes(7_200_000)).toBe('7.2 MB');
      expect(formatBytes(22_000_000)).toBe('22 MB');
      expect(formatBytes(5_000_000)).toBe('5 MB');
      expect(formatBytes(999)).toBe('999 B');
      expect(formatBytes(999_960)).toBe('1 MB');
    });
  });

  describe('presign', () => {
    it('a content type with parameters is checked and signed bare: R2 never sees `; x=y`', async () => {
      const { service } = make();
      const signed = jest
        .spyOn(r2, 'createPresignedUpload')
        .mockResolvedValue({ key: 'k' } as never);

      await service.presign(WS, 'user-1', {
        format: 'IMAGE',
        contentType: 'Image/JPEG; x=y',
        sizeBytes: 412_000,
        filename: 'weekend-box.jpg',
      });

      expect(signed).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'wa-template-media',
          contentType: 'image/jpeg',
        }),
      );
    });

    it('a type the format does not take is still the 422 and R2 is never asked', async () => {
      const { service } = make();
      const signed = jest.spyOn(r2, 'createPresignedUpload');

      const { status, body } = await errorOf(() =>
        service.presign(WS, 'user-1', {
          format: 'IMAGE',
          contentType: 'image/webp; q=1',
          sizeBytes: 10,
          filename: 'a.webp',
        }),
      );

      expect(status).toBe(422);
      expect(body.code).toBe('MEDIA_TYPE_NOT_ALLOWED');
      expect(signed).not.toHaveBeenCalled();
    });
  });

  describe('assertAllowed', () => {
    it('refuses a MOV for a video header, naming the file and its type', async () => {
      const { service } = make();
      const { status, body } = await errorOf(() =>
        service.assertAllowed('VIDEO', {
          name: 'latte-art.mov',
          mimeType: 'video/quicktime',
          sizeBytes: 22_000_000,
        }),
      );
      expect(status).toBe(422);
      expect(body.code).toBe('MEDIA_TYPE_NOT_ALLOWED');
      expect(body.message).toBe(
        'latte-art.mov can’t be used: it’s a MOV file.',
      );
      expect(body.details).toEqual({ allowed: ['video/mp4', 'video/3gpp'] });
    });

    it('names the MIME subtype when the file has no extension', async () => {
      const { service } = make();
      const { body } = await errorOf(() =>
        service.assertAllowed('IMAGE', {
          name: 'banner',
          mimeType: 'image/webp',
          sizeBytes: 10,
        }),
      );
      expect(body.message).toBe('banner can’t be used: it’s a WEBP file.');
    });

    it('refuses a 7.2 MB PNG for an image header with the cap in details', async () => {
      const { service } = make();
      const { status, body } = await errorOf(() =>
        service.assertAllowed('IMAGE', {
          name: 'banner-wide.png',
          mimeType: 'image/png',
          sizeBytes: 7_200_000,
        }),
      );
      expect(status).toBe(422);
      expect(body.code).toBe('MEDIA_TOO_LARGE');
      expect(body.message).toBe('banner-wide.png can’t be used: it’s 7.2 MB.');
      expect(body.details?.maxBytes).toBe(MEDIA.IMAGE.maxBytes);
      expect(MEDIA.IMAGE.maxBytes).toBe(5_000_000);
    });

    it('takes a PNG of exactly 5,000,000 bytes and refuses one byte more (SI cap)', async () => {
      const { service } = make();
      const png = (sizeBytes: number) => ({
        name: 'a.png',
        mimeType: 'image/png',
        sizeBytes,
      });
      expect(() =>
        service.assertAllowed('IMAGE', png(5_000_000)),
      ).not.toThrow();
      const { body } = await errorOf(() =>
        service.assertAllowed('IMAGE', png(5_000_001)),
      );
      expect(body.code).toBe('MEDIA_TOO_LARGE');
    });

    it('reads the bare type, ignoring parameters and case', () => {
      const { service } = make();
      expect(() =>
        service.assertAllowed('VIDEO', {
          name: 'a.mp4',
          mimeType: 'Video/MP4; codecs=avc1',
          sizeBytes: 10,
        }),
      ).not.toThrow();
    });
  });

  describe('resolveSample', () => {
    const uploadRef = async (
      workspaceId: string,
    ): Promise<Extract<MediaRef, { source: 'upload' }>> => {
      const { key, publicUrl } = await r2.createPresignedUpload({
        workspaceId,
        userId: 'user-1',
        kind: 'wa-template-media',
        contentType: 'image/jpeg',
        sizeBytes: 412_000,
        filename: 'weekend-box.jpg',
      });
      return {
        source: 'upload',
        r2Key: key,
        url: publicUrl,
        name: 'weekend-box.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 412_000,
      };
    };

    it('takes an upload of this workspace, typed and sized by its HEAD', async () => {
      const { service } = make();
      const ref = await uploadRef(WS);
      verify.mockResolvedValue({
        exists: true,
        contentType: 'image/jpeg',
        contentLength: 412_000,
      });
      await expect(service.resolveSample(WS, 'IMAGE', ref)).resolves.toEqual({
        kind: 'r2',
        key: ref.r2Key,
        name: 'weekend-box.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 412_000,
      });
      expect(verify).toHaveBeenCalledWith(ref.r2Key);
    });

    it('refuses an upload whose url belongs to another workspace, before any HEAD', async () => {
      const { service } = make();
      const ref = await uploadRef(OTHER_WS);
      const { status, body } = await errorOf(
        service.resolveSample(WS, 'IMAGE', ref),
      );
      expect(status).toBe(422);
      expect(body.code).toBe('VALIDATION_FAILED');
      expect(body.details?.issues).toEqual([
        {
          path: 'header.sample',
          rule: 'header.sample',
          message: 'The file was refused. Pick a JPG or PNG under 5 MB.',
        },
      ]);
      expect(verify).not.toHaveBeenCalled();
    });

    it('refuses an upload whose key is not the one in its url', async () => {
      const { service } = make();
      const ref = await uploadRef(WS);
      const other = await uploadRef(WS);
      const { body } = await errorOf(
        service.resolveSample(WS, 'IMAGE', { ...ref, r2Key: other.r2Key }),
      );
      expect(body.code).toBe('VALIDATION_FAILED');
      expect(verify).not.toHaveBeenCalled();
    });

    it('puts the issue on the path it is given (a carousel card)', async () => {
      const { service } = make();
      const ref = await uploadRef(OTHER_WS);
      const { body } = await errorOf(
        service.resolveSample(
          WS,
          'VIDEO',
          ref,
          'carousel.cards.1.header.sample',
        ),
      );
      expect(body.details?.issues[0]).toMatchObject({
        path: 'carousel.cards.1.header.sample',
        message: 'The file was refused. Pick an MP4 or 3GPP under 16 MB.',
      });
    });

    it('a missing R2 object is 502 HEADER_UPLOAD_FAILED', async () => {
      const { service } = make();
      verify.mockResolvedValue({ exists: false });
      const { status, body } = await errorOf(
        service.resolveSample(WS, 'IMAGE', await uploadRef(WS)),
      );
      expect(status).toBe(502);
      expect(body.code).toBe('HEADER_UPLOAD_FAILED');
    });

    it('checks the HEAD, not the client: a stored HEIC is refused', async () => {
      const { service } = make();
      verify.mockResolvedValue({
        exists: true,
        contentType: 'image/heic',
        contentLength: 1000,
      });
      const { body } = await errorOf(
        service.resolveSample(WS, 'IMAGE', await uploadRef(WS)),
      );
      expect(body.code).toBe('MEDIA_TYPE_NOT_ALLOWED');
    });

    const libraryRef = (
      mediaItemId = ITEM,
    ): Extract<MediaRef, { source: 'library' }> => ({
      source: 'library',
      mediaItemId,
      url: 'https://evil.example/claimed.jpg',
      name: 'claimed.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1,
    });

    it('takes a Library item of this workspace, by its row, not the client', async () => {
      const { service, whereSql } = make([
        {
          name: 'weekend-box.jpg',
          fileUrl: 'https://res.cloudinary.com/x/weekend-box.jpg',
          mimeType: 'image/jpeg',
          fileSize: 412_000,
        },
      ]);
      await expect(
        service.resolveSample(WS, 'IMAGE', libraryRef()),
      ).resolves.toEqual({
        kind: 'url',
        url: 'https://res.cloudinary.com/x/weekend-box.jpg',
        name: 'weekend-box.jpg',
        mimeType: 'image/jpeg',
        maxBytes: MEDIA.IMAGE.maxBytes,
        metaHostsOnly: false,
      });
      const { sql, params } = whereSql();
      expect(sql).toContain('"workspace_id"');
      expect(sql).toContain('"is_deleted"');
      expect(params).toEqual(expect.arrayContaining([ITEM, WS, false]));
    });

    it('refuses a Library item of another workspace (no row for this one)', async () => {
      const { service, whereSql } = make([]);
      const { status, body } = await errorOf(
        service.resolveSample(WS, 'IMAGE', libraryRef()),
      );
      expect(status).toBe(422);
      expect(body.details?.issues[0]).toMatchObject({
        path: 'header.sample',
        rule: 'header.sample',
      });
      expect(whereSql().params).toContain(WS);
      expect(whereSql().params).not.toContain(OTHER_WS);
    });

    it('refuses a Library PDF for an IMAGE header', async () => {
      const { service } = make([
        {
          name: 'menu.pdf',
          fileUrl: 'https://pub.r2.dev/composer/documents/x/menu.pdf',
          mimeType: 'application/pdf',
          fileSize: 200_000,
        },
      ]);
      const { body } = await errorOf(
        service.resolveSample(WS, 'IMAGE', libraryRef()),
      );
      expect(body.code).toBe('MEDIA_TYPE_NOT_ALLOWED');
      expect(body.message).toBe('menu.pdf can’t be used: it’s a PDF file.');
    });

    it('refuses a Library id that is not a uuid without querying', async () => {
      const { service, db } = make([]);
      const { body } = await errorOf(
        service.resolveSample(WS, 'IMAGE', libraryRef('not-a-uuid')),
      );
      expect(body.code).toBe('VALIDATION_FAILED');
      expect(db.select).not.toHaveBeenCalled();
    });

    it('takes an https Meta URL, typed on download', async () => {
      const { service } = make();
      await expect(
        service.resolveSample(WS, 'VIDEO', {
          source: 'meta',
          url: 'https://scontent.whatsapp.net/v/t61/latte.mp4?oh=1',
        }),
      ).resolves.toEqual({
        kind: 'url',
        url: 'https://scontent.whatsapp.net/v/t61/latte.mp4?oh=1',
        name: 'latte.mp4',
        mimeType: null,
        maxBytes: MEDIA.VIDEO.maxBytes,
        metaHostsOnly: true,
      });
    });

    it.each([
      'https://scontent.whatsapp.net/v/t61/a.jpg',
      'https://mmg.whatsapp.net/v/t62/a.jpg',
      'https://scontent-lhr8-1.xx.fbcdn.net/v/t39/a.jpg',
      'https://scontent.cdninstagram.com/v/a.jpg',
      'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1',
    ])('takes a Meta URL on Meta’s media hosts: %s', async (url) => {
      const { service } = make();
      await expect(
        service.resolveSample(WS, 'IMAGE', { source: 'meta', url }),
      ).resolves.toMatchObject({ kind: 'url', url, metaHostsOnly: true });
    });

    it.each([
      'https://evil.example/a.jpg',
      'https://whatsapp.net.evil.example/a.jpg',
      'https://evilwhatsapp.net/a.jpg',
      'https://fbsbx.com/a.jpg',
      'https://other.fbsbx.com/a.jpg',
      'https://graph.facebook.com/v23.0/me',
      'https://169.254.169.254/latest/meta-data/',
    ])(
      'refuses a Meta URL off Meta’s media hosts, on its path: %s',
      async (url) => {
        const { service } = make();
        const { status, body } = await errorOf(
          service.resolveSample(
            WS,
            'IMAGE',
            { source: 'meta', url },
            'carousel.cards.1.header.sample',
          ),
        );
        expect(status).toBe(422);
        expect(body).toMatchObject({
          code: 'VALIDATION_FAILED',
          details: {
            issues: [
              {
                path: 'carousel.cards.1.header.sample',
                rule: 'header.sample',
                message: 'The file was refused. Pick a JPG or PNG under 5 MB.',
              },
            ],
          },
        });
        expect(undici).not.toHaveBeenCalled();
      },
    );

    it.each([
      'http://scontent.whatsapp.net/a.jpg',
      'ftp://x/a.jpg',
      'not a url',
    ])('refuses a Meta URL that is not https: %s', async (url) => {
      const { service } = make();
      const { body } = await errorOf(
        service.resolveSample(WS, 'IMAGE', { source: 'meta', url }),
      );
      expect(body.code).toBe('VALIDATION_FAILED');
    });
  });
});
