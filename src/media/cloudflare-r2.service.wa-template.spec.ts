import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { MEDIA } from '../whatsapp-templates/whatsapp-template-limits';
import { CloudflareR2Service } from './cloudflare-r2.service';

// A WhatsApp template's header sample (spec 5.7): JPG/PNG, MP4/3GPP or PDF,
// up to the largest MEDIA cap, keyed under the workspace. No live call is
// made: signing a URL is local, and the SDK never contacts R2 here.
describe('CloudflareR2Service wa-template-media', () => {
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
  const presign = (
    contentType: string,
    sizeBytes = 1024,
    filename?: string,
    workspaceId = 'ws-1',
  ) =>
    service.createPresignedUpload({
      workspaceId,
      userId: 'user-1',
      kind: 'wa-template-media',
      contentType,
      sizeBytes,
      filename,
    });

  it('presigns a 3GPP video under whatsapp/template-media/<workspace>', async () => {
    const res = await presign('video/3gpp', 1024, 'clip.3gp');
    expect(res.key).toMatch(
      /^whatsapp\/template-media\/ws-1\/user-1\/\d+-[0-9a-f]{24}\.3gp$/,
    );
    expect(res.publicUrl).toBe(`https://pub.r2.dev/${res.key}`);
    expect(res.requiredHeaders).toEqual({});
  });

  it('gives a 3GPP file with no usable name the .3gp extension', async () => {
    const res = await presign('video/3gpp', 1024, 'clip');
    expect(res.key.endsWith('.3gp')).toBe(true);
  });

  it.each([
    ['image/jpeg', 'weekend-box.jpg'],
    ['image/png', 'banner.png'],
    ['video/mp4', 'latte.mp4'],
    ['application/pdf', 'menu.pdf'],
  ])('takes %s', async (type, name) => {
    await expect(presign(type, 1024, name)).resolves.toBeDefined();
  });

  it.each([
    'image/heic',
    'image/webp',
    'video/quicktime',
    'application/msword',
    'image/png;x=1',
    '',
  ])('refuses %p', async (type) => {
    await expect(presign(type)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('caps the kind at the largest MEDIA size (a PDF, 100 MB SI)', async () => {
    const limit = MEDIA.DOCUMENT.maxBytes;
    expect(limit).toBe(100_000_000);
    await expect(presign('application/pdf', limit + 1)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(presign('application/pdf', limit)).resolves.toBeDefined();
  });

  describe('isOwnPublicUrl', () => {
    const own = (url: string, ws = 'ws-1') =>
      service.isOwnPublicUrl(url, 'wa-template-media', ws);

    it('is true for a key it issued, for that workspace only', async () => {
      const { publicUrl } = await presign('image/jpeg', 1024, 'a.jpg');
      expect(own(publicUrl)).toBe(true);
      expect(own(publicUrl, 'ws-2')).toBe(false);
    });

    it("is false for another workspace's key", async () => {
      const { publicUrl } = await presign('image/jpeg', 1024, 'a.jpg', 'ws-2');
      expect(own(publicUrl, 'ws-1')).toBe(false);
    });

    it('is false for an inbox image of the same workspace', async () => {
      const inbox = await service.createPresignedUpload({
        workspaceId: 'ws-1',
        userId: 'user-1',
        kind: 'image',
        contentType: 'image/jpeg',
        sizeBytes: 1024,
        filename: 'a.jpg',
      });
      expect(own(inbox.publicUrl)).toBe(false);
    });
  });
});
