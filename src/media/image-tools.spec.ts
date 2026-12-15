import { UnsupportedMediaTypeException } from '@nestjs/common';
import sharp from 'sharp';
import { crc32, deflateSync } from 'zlib';
import {
  IG_MAX_IMAGE_BYTES,
  SHARP_PIXEL_LIMIT,
  VISION_LONG_EDGE,
  inspectImage,
  isJpeg,
  toInstagramJpeg,
  toVisionJpeg,
} from './image-tools';

/** A real image of the given format, made by sharp itself. */
function make(
  format: 'png' | 'jpeg' | 'webp' | 'gif' | 'avif',
  width = 64,
  height = 48,
  alpha = false,
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: alpha ? 4 : 3,
      background: alpha
        ? { r: 255, g: 0, b: 0, alpha: 0 }
        : { r: 10, g: 120, b: 200 },
    },
  })
    .toFormat(format)
    .toBuffer();
}

describe('sharp is configured for a small container', () => {
  it('runs one thread and keeps no cache', async () => {
    // The first image operation loads and configures sharp, process-wide.
    await inspectImage(await make('png'));
    expect(sharp.concurrency()).toBe(1);
    const cache = sharp.cache();
    expect(cache.memory.max).toBe(0);
    expect(cache.items.max).toBe(0);
  });

  it('caps decoded pixels', () => {
    expect(SHARP_PIXEL_LIMIT).toBeGreaterThan(0);
    expect(SHARP_PIXEL_LIMIT).toBeLessThanOrEqual(100_000_000);
  });
});

describe('inspectImage', () => {
  it.each([
    ['png', 'image/png'],
    ['jpeg', 'image/jpeg'],
    ['webp', 'image/webp'],
    ['gif', 'image/gif'],
    ['avif', 'image/avif'],
  ] as const)('reads a %s: mime from the bytes, real size', async (f, mime) => {
    const info = await inspectImage(await make(f, 120, 80));
    expect(info).toMatchObject({ mime, width: 120, height: 80 });
  });

  it('refuses a video: an image was asked for', async () => {
    const mp4 = Buffer.alloc(64);
    mp4.writeUInt32BE(64, 0);
    mp4.write('ftypisom', 4, 'latin1');
    await expect(inspectImage(mp4)).rejects.toBeInstanceOf(
      UnsupportedMediaTypeException,
    );
  });

  it('refuses an SVG even though sharp itself could render one', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>',
    );
    await expect(inspectImage(svg)).rejects.toBeInstanceOf(
      UnsupportedMediaTypeException,
    );
  });

  it('refuses bytes with a PNG signature that do not decode', async () => {
    const fake = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(200, 7),
    ]);
    await expect(inspectImage(fake)).rejects.toBeInstanceOf(
      UnsupportedMediaTypeException,
    );
  });

  it('keeps a HEIC sharp cannot decode, with no size', async () => {
    // The prebuilt libvips reads AVIF but not HEVC, so an iPhone HEIC is
    // accepted on its signature alone, as Cloudinary accepted it.
    const heic = Buffer.concat([
      Buffer.from([0, 0, 0, 0x18]),
      Buffer.from('ftypheic'),
      Buffer.alloc(100),
    ]);
    await expect(inspectImage(heic)).resolves.toEqual({
      mime: 'image/heic',
      ext: 'heic',
      width: null,
      height: null,
    });
  });

  it('reads the size of an image above the decode cap (header only)', async () => {
    // metadata() never decodes, so a 400 MP header is still sized - sharp's
    // own default would refuse it. A hand-built PNG: only its header is real.
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(20_000, 0);
    ihdr.writeUInt32BE(20_000, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // truecolour
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(Buffer.alloc(10))),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    const info = await inspectImage(png);
    expect([info.width, info.height]).toEqual([20_000, 20_000]);
  });
});

// A phone photo is stored sideways with an EXIF orientation that says how
// to turn it. Its size is the size people SEE, which is what every platform
// check (aspect ratio, minimum width) must use.
describe('inspectImage reads the size as shown (EXIF orientation)', () => {
  async function jpegWithOrientation(orientation: number): Promise<Buffer> {
    return sharp({
      create: { width: 400, height: 300, channels: 3, background: '#246' },
    })
      .jpeg()
      .withMetadata({ orientation })
      .toBuffer();
  }

  it.each([5, 6, 7, 8])(
    'orientation %i (a quarter turn) swaps width and height',
    async (orientation) => {
      const info = await inspectImage(await jpegWithOrientation(orientation));
      expect([info.width, info.height]).toEqual([300, 400]);
    },
  );

  it.each([1, 2, 3, 4])(
    'orientation %i keeps width and height',
    async (orientation) => {
      const info = await inspectImage(await jpegWithOrientation(orientation));
      expect([info.width, info.height]).toEqual([400, 300]);
    },
  );
});

describe('sharp is loaded on first use, never at import', () => {
  it('importing image-tools does not load sharp, and a broken sharp fails only the operation', async () => {
    let loaded = false;
    let tools: typeof import('./image-tools') | undefined;
    jest.isolateModules(() => {
      jest.doMock('sharp', () => {
        loaded = true;
        throw new Error('Could not load the "sharp" module using the linux-x64 runtime');
      });
      // Importing must neither load sharp nor throw.
      tools = jest.requireActual<typeof import('./image-tools')>('./image-tools');
    });
    expect(tools).toBeDefined();
    expect(loaded).toBe(false);
    await expect(tools!.inspectImage(await make('png'))).rejects.toThrow(
      /image processing is unavailable/i,
    );
    expect(loaded).toBe(true);
    jest.dontMock('sharp');
  });
});

describe('isJpeg', () => {
  it('is true only for JPEG bytes', async () => {
    expect(isJpeg(await make('jpeg'))).toBe(true);
    expect(isJpeg(await make('png'))).toBe(false);
    expect(isJpeg(await make('webp'))).toBe(false);
  });
});

describe('toInstagramJpeg', () => {
  it.each(['png', 'webp', 'gif'] as const)(
    'turns a %s into a JPEG of the same size',
    async (f) => {
      const out = await toInstagramJpeg(await make(f, 300, 200));
      const meta = await sharp(out).metadata();
      expect(meta.format).toBe('jpeg');
      expect([meta.width, meta.height]).toEqual([300, 200]);
    },
  );

  it('puts transparency on white, not black', async () => {
    const out = await toInstagramJpeg(await make('png', 20, 20, true));
    const { data } = await sharp(out)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(data[0]).toBeGreaterThan(240);
    expect(data[1]).toBeGreaterThan(240);
    expect(data[2]).toBeGreaterThan(240);
  });

  it("stays under Instagram's 8 MB image limit", async () => {
    expect(IG_MAX_IMAGE_BYTES).toBe(8 * 1024 * 1024);
    const out = await toInstagramJpeg(await make('png', 200, 200), {
      maxBytes: 2_000,
    });
    expect(out.length).toBeLessThanOrEqual(2_000);
  });

  it('refuses an image over the pixel cap instead of decoding it', async () => {
    await expect(
      toInstagramJpeg(await make('png', 200, 200), { pixelLimit: 100 }),
    ).rejects.toThrow();
  });
});

describe('toVisionJpeg', () => {
  it('shrinks the long edge to 1024 and returns a JPEG', async () => {
    expect(VISION_LONG_EDGE).toBe(1024);
    const out = await toVisionJpeg(await make('png', 3000, 1500));
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe('jpeg');
    expect([meta.width, meta.height]).toEqual([1024, 512]);
  });

  it('never enlarges a small image', async () => {
    const out = await toVisionJpeg(await make('webp', 300, 200));
    const meta = await sharp(out).metadata();
    expect([meta.width, meta.height]).toEqual([300, 200]);
  });
});
