import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { CloudflareR2Service, r2MaxBytes } from './cloudflare-r2.service';

// An audio FILE picked in the Inbox: the voice note's type and size rules,
// under its own prefix.
describe('CloudflareR2Service inbox audio presign', () => {
  const env: Record<string, string> = {
    CLOUDFLARE_R2_ACCOUNT_ID: 'acct',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
    CLOUDFLARE_R2_BUCKET: 'bucket',
    CLOUDFLARE_R2_PUBLIC_URL: 'https://pub.r2.dev',
  };
  const service = new CloudflareR2Service({
    get: (name: string, fallback?: string) => env[name] ?? fallback,
  } as unknown as ConfigService);
  const presign = (contentType: string, sizeBytes = 1024, filename?: string) =>
    service.createPresignedUpload({
      workspaceId: 'ws-1',
      userId: 'user-1',
      kind: 'audio',
      contentType,
      sizeBytes,
      filename,
    });

  it('takes an mp3 under inbox/audio/<workspace>', async () => {
    const res = await presign('audio/mpeg', 1024, 'song.mp3');
    expect(res.key).toMatch(
      /^inbox\/audio\/ws-1\/user-1\/\d+-[0-9a-f]{24}\.mp3$/,
    );
    expect(service.isOwnPublicUrl(res.publicUrl, 'audio', 'ws-1')).toBe(true);
  });

  it.each(['audio/x-m4a', 'audio/wav', 'audio/ogg', 'audio/webm;codecs=opus'])(
    'takes %s like a voice note',
    async (type) => {
      await expect(presign(type)).resolves.toBeDefined();
    },
  );

  it.each(['video/mp4', 'application/pdf', 'audio/flac'])(
    'refuses %s like a voice note',
    async (type) => {
      await expect(presign(type)).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('has the voice cap: 25 MiB', async () => {
    expect(r2MaxBytes('audio')).toBe(r2MaxBytes('voice'));
    const cap = 25 * 1024 * 1024;
    await expect(presign('audio/mpeg', cap)).resolves.toBeDefined();
    await expect(presign('audio/mpeg', cap + 1)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
