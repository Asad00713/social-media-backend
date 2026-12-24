import {
  billedTiles,
  IMAGE_SIZES,
  imageGenerationCost,
  REFERENCE_MAX_EDGE,
} from './image-generation.constants';

/** The same credit value every operation is priced at (ai-token.service.ts). */
const DOLLARS_PER_CREDIT = 0.000054;

describe('image generation sizes', () => {
  it('is the fixed table the frontend shares', () => {
    expect(IMAGE_SIZES).toEqual({
      square: { width: 1024, height: 1024 },
      portrait: { width: 896, height: 1120 },
      landscape: { width: 1344, height: 768 },
      story: { width: 768, height: 1344 },
    });
  });

  it("every size is inside klein's first megapixel and the 256–1920 range", () => {
    for (const { width, height } of Object.values(IMAGE_SIZES)) {
      expect(width * height).toBeLessThanOrEqual(1024 * 1024);
      for (const side of [width, height]) {
        expect(side).toBeGreaterThanOrEqual(256);
        expect(side).toBeLessThanOrEqual(1920);
        expect(side % 16).toBe(0);
      }
    }
  });

  it('a reference is kept under 512 px', () => {
    expect(REFERENCE_MAX_EDGE).toBeLessThan(512);
  });
});

describe('imageGenerationCost', () => {
  it('bills dev tiles rounded UP per side: square 4, every other size 6', () => {
    expect(billedTiles('square')).toBe(4);
    expect(billedTiles('portrait')).toBe(6);
    expect(billedTiles('landscape')).toBe(6);
    expect(billedTiles('story')).toBe(6);
  });

  it('dev: 870 square, 1296 for a 6-tile size, never under its tile cost', () => {
    expect(imageGenerationCost('dev', 'square', 0)).toBe(870);
    for (const aspect of ['portrait', 'landscape', 'story'] as const) {
      const credits = imageGenerationCost('dev', aspect, 0);
      expect(credits).toBe(1296);
      // 6 output tiles x 28 steps x $0.00041, at cost.
      expect(credits).toBeGreaterThanOrEqual(
        Math.floor((6 * 28 * 0.00041) / DOLLARS_PER_CREDIT),
      );
    }
  });

  it('klein does not move with the size: every size is inside its first MP', () => {
    for (const aspect of [
      'square',
      'portrait',
      'landscape',
      'story',
    ] as const) {
      expect(imageGenerationCost('klein', aspect, 0)).toBe(300);
    }
  });

  it('covers four references at Workers AI prices, on the dearest size', () => {
    // klein: $0.015 first MP + $0.002/MP of input (4 x ~0.26 MP) + enhancer.
    const klein = 0.015 + 0.002 * 4 * 0.26 + 0.001;
    // dev: 6 output tiles + 4 input tiles, 28 steps each, + enhancer.
    const dev = 6 * 28 * 0.00041 + 4 * 28 * 0.00021 + 0.001;
    expect(imageGenerationCost('klein', 'portrait', 4)).toBeGreaterThanOrEqual(
      Math.floor((klein / DOLLARS_PER_CREDIT) * 0.9),
    );
    expect(imageGenerationCost('dev', 'portrait', 4)).toBeGreaterThanOrEqual(
      Math.floor((dev / DOLLARS_PER_CREDIT) * 0.9),
    );
  });

  it('clamps the reference count', () => {
    expect(imageGenerationCost('klein', 'square', -1)).toBe(
      imageGenerationCost('klein', 'square', 0),
    );
    expect(imageGenerationCost('dev', 'square', 9)).toBe(
      imageGenerationCost('dev', 'square', 4),
    );
  });
});
