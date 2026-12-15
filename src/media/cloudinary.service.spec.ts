import type { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { v2 as cloudinary, type UploadApiResponse } from 'cloudinary';
import { CloudinaryService } from './cloudinary.service';

const SECRET = 'test-secret';

function service(configured = true) {
  const values: Record<string, string> = configured
    ? {
        CLOUDINARY_CLOUD_NAME: 'acme',
        CLOUDINARY_API_KEY: 'key',
        CLOUDINARY_API_SECRET: SECRET,
      }
    : {};
  const config = {
    get: (k: string) => values[k],
  } as unknown as ConfigService;
  return new CloudinaryService(config);
}

function apiResponse(over: Partial<UploadApiResponse> = {}): UploadApiResponse {
  return {
    public_id: 'library/ws/abc',
    url: 'http://res.cloudinary.com/acme/image/upload/v1/library/ws/abc.png',
    secure_url:
      'https://res.cloudinary.com/acme/image/upload/v1/library/ws/abc.png',
    format: 'png',
    resource_type: 'image',
    bytes: 10,
    ...over,
  } as UploadApiResponse;
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('CloudinaryService', () => {
  // New pictures go to R2. Cloudinary keeps its legacy files (read and
  // delete) and takes only a video the server itself received: no upload by
  // URL, by base64 or by a browser signature is left to call.
  it('offers no URL, base64 or browser-signed upload any more', () => {
    const svc = service() as unknown as Record<string, unknown>;
    expect(svc.uploadFromUrl).toBeUndefined();
    expect(svc.uploadFromBase64).toBeUndefined();
    expect(svc.generateSignedUploadParams).toBeUndefined();
  });

  describe('getResourceBytes', () => {
    it('returns the stored size', async () => {
      const resource = jest
        .spyOn(cloudinary.api, 'resource')
        .mockResolvedValue({ bytes: 1234 } as never);
      await expect(
        service().getResourceBytes('library/ws/abc', 'video'),
      ).resolves.toEqual({ kind: 'size', bytes: 1234 });
      expect(resource).toHaveBeenCalledWith('library/ws/abc', {
        resource_type: 'video',
      });
    });

    it('is missing on a 404', async () => {
      jest
        .spyOn(cloudinary.api, 'resource')
        .mockRejectedValue({ error: { message: 'Not found', http_code: 404 } });
      await expect(
        service().getResourceBytes('library/ws/none', 'image'),
      ).resolves.toEqual({ kind: 'missing' });
    });

    it('is an error on any other failure, or without a size', async () => {
      const resource = jest.spyOn(cloudinary.api, 'resource');
      resource.mockRejectedValueOnce({
        error: { message: 'Rate limited', http_code: 420 },
      });
      await expect(
        service().getResourceBytes('library/ws/a', 'image'),
      ).resolves.toEqual({ kind: 'error' });
      resource.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(
        service().getResourceBytes('library/ws/a', 'image'),
      ).resolves.toEqual({ kind: 'error' });
      resource.mockResolvedValueOnce({} as never);
      await expect(
        service().getResourceBytes('library/ws/a', 'image'),
      ).resolves.toEqual({ kind: 'error' });
    });

    it('is an error when Cloudinary is not configured', async () => {
      await expect(
        service(false).getResourceBytes('library/ws/a', 'image'),
      ).resolves.toEqual({ kind: 'error' });
    });
  });

  describe('uploads', () => {
    /** upload_stream answering `response` once the bytes are written. */
    function streamAnswering(response: UploadApiResponse) {
      return jest
        .spyOn(cloudinary.uploader, 'upload_stream')
        .mockImplementation(((
          _opts: unknown,
          cb: (e: undefined, r: UploadApiResponse) => void,
        ) => ({ end: () => cb(undefined, response) })) as never);
    }

    it("reports Cloudinary's existing flag", async () => {
      streamAnswering(apiResponse({ existing: true }));
      const res = await service().uploadFromBuffer(Buffer.from('x'), {
        publicId: 'library/ws/abc',
      });
      expect(res.existing).toBe(true);
    });

    it('a fresh upload is not existing', async () => {
      streamAnswering(apiResponse());
      const res = await service().uploadFromBuffer(Buffer.from('x'), {
        publicId: 'library/ws/abc',
      });
      expect(res.existing).toBe(false);
    });

    it('an explicit public id gets no default folder in front of it', async () => {
      const upload = streamAnswering(apiResponse());
      await service().uploadFromBuffer(Buffer.from('x'), {
        publicId: 'library/ws/abc',
      });
      const opts = upload.mock.calls[0][0] as unknown as Record<
        string,
        unknown
      >;
      expect(opts.public_id).toBe('library/ws/abc');
      expect(opts).not.toHaveProperty('folder');
      expect(opts.overwrite).toBe(false);
    });

    it('without a public id the default folder still applies', async () => {
      const upload = streamAnswering(apiResponse());
      await service().uploadFromBuffer(Buffer.from('x'));
      const opts = upload.mock.calls[0][0] as unknown as Record<
        string,
        unknown
      >;
      expect(opts.folder).toBe('social-media');
    });
  });
});
