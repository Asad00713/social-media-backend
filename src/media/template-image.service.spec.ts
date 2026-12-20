import { Logger } from '@nestjs/common';
import type { InstagramJpegService } from './instagram-jpeg.service';
import { TemplateImageService } from './template-image.service';

// The JPEG service is a stub: no request can leave this spec.
// sniffMedia needs 12 bytes or more, so every head is padded to 16.
const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc(16)]).subarray(0, 16);
const JPEG_HEAD = pad(
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]),
);
const PNG_HEAD = pad(
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
);
// RIFF....WEBPVP8 : what the failed send (Meta 131053) really was, named .jpg.
const WEBP_HEAD = pad(
  Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x36, 0x43, 0, 0]),
    Buffer.from('WEBPVP8 '),
  ]),
);
const MP4_HEAD = pad(
  Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom')]),
);

const SRC = 'https://pub.r2.dev/whatsapp/template-media/ws/a/photo.jpg';
const CONVERTED = 'https://pub.r2.dev/derived/ig-jpeg/abc.jpg';

function build(head: Buffer | Error, convert: string | Error = CONVERTED) {
  const jpeg = {
    readHead: jest.fn(() =>
      head instanceof Error ? Promise.reject(head) : Promise.resolve(head),
    ),
    ensureJpeg: jest.fn(() =>
      convert instanceof Error
        ? Promise.reject(convert)
        : Promise.resolve(convert),
    ),
  };
  const service = new TemplateImageService(
    jpeg as unknown as InstagramJpegService,
  );
  return { service, jpeg };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('TemplateImageService.forTemplate', () => {
  it('a real JPEG is sent as it is', async () => {
    const c = build(JPEG_HEAD);
    await expect(c.service.forTemplate(SRC)).resolves.toBe(SRC);
    expect(c.jpeg.ensureJpeg).not.toHaveBeenCalled();
  });

  it('a real PNG is sent as it is', async () => {
    const c = build(PNG_HEAD);
    await expect(c.service.forTemplate(SRC)).resolves.toBe(SRC);
    expect(c.jpeg.ensureJpeg).not.toHaveBeenCalled();
  });

  it('a WebP named .jpg is sent as its JPEG copy', async () => {
    const c = build(WEBP_HEAD);
    await expect(c.service.forTemplate(SRC)).resolves.toBe(CONVERTED);
    expect(c.jpeg.ensureJpeg).toHaveBeenCalledWith(SRC);
  });

  it('a video or a document is never converted', async () => {
    const c = build(MP4_HEAD);
    await expect(c.service.forTemplate(SRC)).resolves.toBe(SRC);
    expect(c.jpeg.ensureJpeg).not.toHaveBeenCalled();
  });

  it('a link that cannot be read is sent as it is (Meta decides)', async () => {
    const c = build(new Error('timeout'));
    await expect(c.service.forTemplate(SRC)).resolves.toBe(SRC);
    expect(c.jpeg.ensureJpeg).not.toHaveBeenCalled();
  });

  it('a picture that cannot be converted is sent as it is', async () => {
    const c = build(WEBP_HEAD, new Error('could not be converted'));
    await expect(c.service.forTemplate(SRC)).resolves.toBe(SRC);
  });
});

describe('TemplateImageService.sendableValues', () => {
  it('replaces the header link and every card link, and leaves the rest', async () => {
    const c = build(WEBP_HEAD);
    const values = {
      header: { media: { link: SRC } },
      variables: [{ component: 'BODY' as const, key: '1', value: 'Amy' }],
      cards: [
        { cardIndex: 0, media: { link: SRC } },
        { cardIndex: 1, media: { link: SRC } },
      ],
    };
    const out = await c.service.sendableValues(values);
    expect(out).toEqual({
      header: { media: { link: CONVERTED } },
      variables: values.variables,
      cards: [
        { cardIndex: 0, media: { link: CONVERTED } },
        { cardIndex: 1, media: { link: CONVERTED } },
      ],
    });
    // The caller's values are never changed in place.
    expect(values.header.media.link).toBe(SRC);
  });

  it('keeps a document header filename', async () => {
    const c = build(WEBP_HEAD);
    const out = await c.service.sendableValues({
      header: { media: { link: SRC, filename: 'menu.jpg' } },
      variables: [],
    });
    expect(out.header).toEqual({
      media: { link: CONVERTED, filename: 'menu.jpg' },
    });
  });

  it('a text header, a location header or no header reads nothing', async () => {
    const c = build(WEBP_HEAD);
    const text = { header: { text: 'Hi' }, variables: [] };
    await expect(c.service.sendableValues(text)).resolves.toEqual(text);
    const none = { variables: [] };
    await expect(c.service.sendableValues(none)).resolves.toEqual(none);
    expect(c.jpeg.readHead).not.toHaveBeenCalled();
  });
});
