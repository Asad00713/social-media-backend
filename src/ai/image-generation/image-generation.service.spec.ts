import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';
import { toReferencePng } from '../../media/image-tools';
import {
  AI_GENERATED_TAG,
  ImageGenerationService,
  NOT_CONFIGURED_MESSAGE,
  type GenerateImageInput,
} from './image-generation.service';
import { ImageProviderError } from './workers-ai-image.client';
import type { EnhancedPrompt } from './image-prompt-enhancer';
import { AI_OPERATION_COSTS } from '../services/ai-token.service';
import { IMAGE_GENERATION_COSTS } from './image-generation.constants';

const ENHANCED = 'ENHANCED: a cinematic eid poster, crescent moon, #0b3d91';
const GENERATED_PNG = Buffer.from('generated-picture-bytes');

interface HarnessOpts {
  configured?: boolean;
  enhanced?: Partial<EnhancedPrompt>;
  hasCredits?: boolean;
  /** A credit balance every check is measured against. */
  balance?: number;
  kitColors?: string[];
  kitLogoUrl?: string;
  providerError?: ImageProviderError;
  meterError?: Error;
}

function harness(o: HarnessOpts = {}) {
  const client = {
    isConfigured: jest.fn(() => o.configured ?? true),
    generate: jest.fn(() =>
      o.providerError
        ? Promise.reject(o.providerError)
        : Promise.resolve(GENERATED_PNG),
    ),
  };
  const enhancer = {
    enhance: jest.fn(
      (): Promise<EnhancedPrompt> =>
        Promise.resolve({
          prompt: ENHANCED,
          model: 'klein',
          aspect: 'square',
          reason: 'simple scene',
          enhanced: true,
          inputTokens: 800,
          outputTokens: 250,
          ...o.enhanced,
        }),
    ),
  };
  const charges: Array<{
    operation: string;
    summary: string;
    tokensUsed?: number;
    tokensRequired?: number;
  }> = [];
  const tokens = {
    checkTokens: jest.fn((_ws: string, _op: string, required: number) =>
      Promise.resolve(
        o.balance !== undefined
          ? {
              hasAccess: o.balance >= required,
              message: `Insufficient tokens. You need ${required} tokens but only have ${o.balance} available.`,
            }
          : {
              hasAccess: o.hasCredits ?? true,
              message:
                'Insufficient tokens. You need 300 tokens but only have 12 available.',
            },
      ),
    ),
    executeWithTokens: jest.fn(
      async (
        _ws: string,
        _user: string,
        operation: string,
        _platform: string | undefined,
        summary: string,
        run: () => Promise<{ result: unknown; tokensUsed?: number }>,
        opts: { tokensRequired?: number } = {},
      ) => {
        if (o.meterError) throw o.meterError;
        const out = await run();
        charges.push({
          operation,
          summary,
          tokensUsed: out.tokensUsed,
          tokensRequired: opts.tokensRequired,
        });
        return { result: out.result, usage: {} };
      },
    ),
  };
  const ingest = {
    ingestBuffer: jest.fn().mockResolvedValue({
      upload: {
        secureUrl: 'https://media.example.com/ws-1/ai.png',
        width: 1024,
        height: 1024,
      },
      libraryItem: { id: 'lib-1' },
    }),
  };
  const quota = { assertCanStore: jest.fn().mockResolvedValue(undefined) };
  const brandKit = {
    get: jest.fn().mockResolvedValue({
      colors: o.kitColors ?? [],
      logo: o.kitLogoUrl ? { mediaId: 'logo-1', url: o.kitLogoUrl } : null,
    }),
  };
  const service = new ImageGenerationService(
    client as never,
    enhancer as never,
    tokens as never,
    ingest as never,
    quota as never,
    brandKit as never,
  );
  return {
    service,
    client,
    enhancer,
    tokens,
    charges,
    ingest,
    quota,
    brandKit,
  };
}

const base: GenerateImageInput = {
  workspaceId: 'ws-1',
  userId: 'u-1',
  prompt: 'eid sale poster. 30% off',
};

describe('ImageGenerationService: not configured', () => {
  it('answers ok:false, and calls nothing paid', async () => {
    const h = harness({ configured: false });
    const out = await h.service.generate(base);
    expect(out).toEqual({
      ok: false,
      code: 'not_configured',
      message: NOT_CONFIGURED_MESSAGE,
    });
    expect(h.enhancer.enhance).not.toHaveBeenCalled();
    expect(h.client.generate).not.toHaveBeenCalled();
    expect(h.tokens.executeWithTokens).not.toHaveBeenCalled();
  });
});

describe('ImageGenerationService: the hidden enhancer', () => {
  it('sends the ENHANCED prompt to the model and never returns it', async () => {
    const h = harness();
    const out = await h.service.generate(base);

    expect(h.enhancer.enhance).toHaveBeenCalledTimes(1);
    expect(h.client.generate).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: ENHANCED, model: 'klein' }),
    );
    expect(out).toEqual({
      ok: true,
      image: {
        url: 'https://media.example.com/ws-1/ai.png',
        width: 1024,
        height: 1024,
        libraryItemId: 'lib-1',
        model: 'flux-2-klein-9b',
        aspect: 'square',
      },
    });
    expect(JSON.stringify(out)).not.toContain('ENHANCED');
  });

  it('logs and names the Library item with the user words, not the enhanced prompt', async () => {
    const h = harness();
    await h.service.generate(base);

    expect(h.charges[0].summary).toBe('eid sale poster. 30% off');
    expect(h.ingest.ingestBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        buffer: GENERATED_PNG,
        originalName: 'eid sale poster. 30% off.png',
        resourceType: 'image',
        tags: [AI_GENERATED_TAG],
      }),
    );
    expect(JSON.stringify(h.ingest.ingestBuffer.mock.calls)).not.toContain(
      'ENHANCED',
    );
  });

  it('gives the enhancer the brand kit, the aspect and the purpose', async () => {
    const h = harness({ kitColors: ['#0b3d91'] });
    await h.service.generate({
      ...base,
      aspect: 'portrait',
      purpose: 'Instagram post',
    });
    expect(h.enhancer.enhance).toHaveBeenCalledWith({
      prompt: 'eid sale poster. 30% off',
      purpose: 'Instagram post',
      aspect: 'portrait',
      referenceCount: 0,
      brandKit: { colors: ['#0b3d91'] },
    });
  });

  it('uses the size of the aspect the pipeline settled on', async () => {
    const h = harness({ enhanced: { aspect: 'landscape' } });
    const out = await h.service.generate(base);
    expect(h.client.generate).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1344, height: 768 }),
    );
    expect(out.ok && out.image.aspect).toBe('landscape');
  });

  it('exactPrompt skips the enhancer and the brand kit: the words go as given', async () => {
    const h = harness({ kitColors: ['#0b3d91'] });
    await h.service.generate({ ...base, exactPrompt: true, aspect: 'story' });

    expect(h.enhancer.enhance).not.toHaveBeenCalled();
    expect(h.brandKit.get).not.toHaveBeenCalled();
    expect(h.client.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: 'eid sale poster. 30% off',
        model: 'klein',
        width: 768,
        height: 1344,
      }),
    );
  });
});

describe('ImageGenerationService: model routing', () => {
  it.each([
    ['auto follows the enhancer (dev)', 'auto', 'dev', 'dev'],
    ['auto follows the enhancer (klein)', 'auto', 'klein', 'klein'],
    ['high forces dev', 'high', 'klein', 'dev'],
    ['standard forces klein', 'standard', 'dev', 'klein'],
  ] as const)('%s', async (_label, quality, pick, expected) => {
    const h = harness({ enhanced: { model: pick } });
    await h.service.generate({ ...base, quality });
    expect(h.client.generate).toHaveBeenCalledWith(
      expect.objectContaining({ model: expected }),
    );
    expect(h.charges[0].operation).toBe(`image_generation_${expected}`);
  });

  it('a reference image does not force dev: klein takes references too', async () => {
    const h = harness({ enhanced: { model: 'klein' } });
    const ref = await sharp({
      create: { width: 1200, height: 800, channels: 3, background: '#336699' },
    })
      .jpeg()
      .toBuffer();
    h.service.fetchReference = jest.fn(() =>
      Promise.resolve(new Response(new Uint8Array(ref), { status: 200 })),
    );

    await h.service.generate({
      ...base,
      referenceImageUrls: ['https://cdn.example.com/mug.jpg'],
    });

    const call = h.client.generate.mock.calls[0] as unknown as [
      { model: string; references: Buffer[] },
    ];
    expect(call[0].model).toBe('klein');
    expect(call[0].references).toHaveLength(1);
    const meta = await sharp(call[0].references[0]).metadata();
    expect(meta.format).toBe('png');
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThan(512);
    expect(h.enhancer.enhance).toHaveBeenCalledWith(
      expect.objectContaining({ referenceCount: 1 }),
    );
  });

  it('refuses a reference that is not https, before anything paid', async () => {
    const h = harness();
    const out = await h.service.generate({
      ...base,
      referenceImageUrls: ['http://cdn.example.com/a.jpg'],
    });
    expect(out).toMatchObject({ ok: false, code: 'reference' });
    expect(h.enhancer.enhance).not.toHaveBeenCalled();
    expect(h.client.generate).not.toHaveBeenCalled();
  });

  it('refuses more than four references', async () => {
    const h = harness();
    const out = await h.service.generate({
      ...base,
      referenceImageUrls: [1, 2, 3, 4, 5].map(
        (i) => `https://x.example/${i}.png`,
      ),
    });
    expect(out).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('ImageGenerationService: credits', () => {
  it('charges each model its own price, with the price as the requirement', async () => {
    const klein = harness({ enhanced: { model: 'klein' } });
    await klein.service.generate(base);
    const dev = harness({ enhanced: { model: 'dev' } });
    await dev.service.generate(base);

    expect(klein.charges[0]).toMatchObject({
      operation: 'image_generation_klein',
      tokensUsed: 300,
      tokensRequired: 300,
    });
    expect(dev.charges[0]).toMatchObject({
      operation: 'image_generation_dev',
      tokensUsed: 870,
      tokensRequired: 870,
    });
    // The flat table serves the same bases.
    expect(AI_OPERATION_COSTS.image_generation_klein).toBe(300);
    expect(AI_OPERATION_COSTS.image_generation_dev).toBe(870);
  });

  it('a reference adds its per-reference price', async () => {
    const h = harness({ enhanced: { model: 'dev' } });
    const png = await sharp({
      create: { width: 64, height: 64, channels: 3, background: '#000' },
    })
      .png()
      .toBuffer();
    h.service.fetchReference = jest.fn(() =>
      Promise.resolve(new Response(new Uint8Array(png), { status: 200 })),
    );
    await h.service.generate({
      ...base,
      referenceImageUrls: [
        'https://a.example/1.png',
        'https://a.example/2.png',
      ],
    });
    expect(h.charges[0].tokensUsed).toBe(
      IMAGE_GENERATION_COSTS.dev.base +
        4 * IMAGE_GENERATION_COSTS.dev.perTile +
        2 * IMAGE_GENERATION_COSTS.dev.perReference,
    );
  });

  it('a non-square dev image is charged its 6 tiles', async () => {
    const h = harness({ enhanced: { model: 'dev', aspect: 'portrait' } });
    await h.service.generate(base);
    expect(h.charges[0]).toMatchObject({
      operation: 'image_generation_dev',
      tokensUsed: 1296,
      tokensRequired: 1296,
    });
  });

  it('the pre-enhancer check asks for the cheapest the request can become', async () => {
    const auto = harness();
    await auto.service.generate({ ...base, aspect: 'story' });
    expect(auto.tokens.checkTokens).toHaveBeenCalledWith(
      'ws-1',
      'image_generation_klein',
      300,
    );

    const high = harness({ enhanced: { model: 'dev' } });
    await high.service.generate({ ...base, quality: 'high', aspect: 'story' });
    expect(high.tokens.checkTokens).toHaveBeenCalledWith(
      'ws-1',
      'image_generation_dev',
      1296,
    );

    const highNoAspect = harness({ enhanced: { model: 'dev' } });
    await highNoAspect.service.generate({ ...base, quality: 'high' });
    expect(highNoAspect.tokens.checkTokens).toHaveBeenCalledWith(
      'ws-1',
      'image_generation_dev',
      870,
    );
  });

  it('auto: a dev pick the balance cannot cover falls back to klein', async () => {
    const h = harness({ balance: 500, enhanced: { model: 'dev' } });
    const out = await h.service.generate(base);
    expect(out).toMatchObject({
      ok: true,
      image: { model: 'flux-2-klein-9b' },
    });
    expect(h.client.generate).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'klein' }),
    );
    // Charged what was generated: klein, not the dev price and not nothing.
    expect(h.charges).toEqual([
      expect.objectContaining({
        operation: 'image_generation_klein',
        tokensUsed: 300,
        tokensRequired: 300,
      }),
    ]);
  });

  it("'high' with dev unaffordable refuses with the credits message, no Cloudflare call", async () => {
    const h = harness({ balance: 500, enhanced: { model: 'dev' } });
    const out = await h.service.generate({ ...base, quality: 'high' });
    expect(out).toEqual({
      ok: false,
      code: 'credits',
      message:
        'Insufficient tokens. You need 870 tokens but only have 500 available.',
    });
    expect(h.client.generate).not.toHaveBeenCalled();
    expect(h.charges).toHaveLength(0);
  });

  it('a 6-tile dev the balance covers is kept, and charged its 6 tiles', async () => {
    const h = harness({
      balance: 1296,
      enhanced: { model: 'dev', aspect: 'landscape' },
    });
    await h.service.generate(base);
    expect(h.charges[0]).toMatchObject({
      operation: 'image_generation_dev',
      tokensUsed: 1296,
    });
  });

  it('out of credits: refused before the enhancer runs, naming the limit', async () => {
    const h = harness({ hasCredits: false });
    const out = await h.service.generate(base);
    expect(out).toEqual({
      ok: false,
      code: 'credits',
      message:
        'Insufficient tokens. You need 300 tokens but only have 12 available.',
    });
    expect(h.enhancer.enhance).not.toHaveBeenCalled();
    expect(h.client.generate).not.toHaveBeenCalled();
  });

  it("the metered call's own refusal (e.g. dev unaffordable) comes back as ok:false", async () => {
    const h = harness({
      enhanced: { model: 'dev' },
      meterError: new BadRequestException({
        statusCode: 400,
        code: 'AI_CREDITS_EXHAUSTED',
        message:
          'Insufficient tokens. You need 870 tokens but only have 400 available.',
      }),
    });
    const out = await h.service.generate(base);
    expect(out).toEqual({
      ok: false,
      code: 'failed',
      message:
        'Insufficient tokens. You need 870 tokens but only have 400 available.',
    });
  });

  it('a provider failure is not charged and says what happened', async () => {
    const h = harness({
      providerError: new ImageProviderError('content_policy', 'HTTP 400'),
    });
    const out = await h.service.generate(base);
    expect(out).toMatchObject({ ok: false, code: 'provider' });
    expect((out as { message: string }).message).toContain('safety filter');
    expect(h.charges).toHaveLength(0);
    expect(h.ingest.ingestBuffer).not.toHaveBeenCalled();
  });
});

describe('ImageGenerationService: branded post graphics', () => {
  const OVERLAY = {
    headline: 'EID SALE — 30% OFF',
    subline: 'All week, in store & online',
    cta: 'Shop now',
  };
  const branded: GenerateImageInput = {
    ...base,
    style: 'branded',
    overlayText: OVERLAY,
    aspect: 'portrait',
  };

  async function pngOf(color: string): Promise<Buffer> {
    return sharp({
      create: { width: 300, height: 120, channels: 3, background: color },
    })
      .png()
      .toBuffer();
  }

  it('always runs on dev, even when the enhancer guessed klein or quality is standard', async () => {
    const h = harness({ enhanced: { model: 'klein', aspect: 'portrait' } });
    await h.service.generate({ ...branded, quality: 'standard' });
    expect(h.client.generate).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'dev' }),
    );
    expect(h.charges[0]).toMatchObject({
      operation: 'image_generation_dev',
      tokensUsed: 1296,
    });
  });

  it('hands the overlay text to the enhancer verbatim, with the brand colours', async () => {
    const h = harness({ kitColors: ['#0b3d91', '#ffcc00'] });
    await h.service.generate(branded);
    expect(h.enhancer.enhance).toHaveBeenCalledWith(
      expect.objectContaining({
        style: 'branded',
        overlayText: OVERLAY,
        brandKit: { colors: ['#0b3d91', '#ffcc00'] },
        logoReference: false,
      }),
    );
  });

  it('every overlay line reaches the model verbatim, even when the enhancer dropped it', async () => {
    // The enhancer wrote the headline but lost the subline and the CTA.
    const h = harness({
      enhanced: { prompt: 'A bold poster reading "EID SALE — 30% OFF".' },
    });
    await h.service.generate(branded);
    const sent = (
      h.client.generate.mock.calls[0] as unknown as [{ prompt: string }]
    )[0].prompt;
    for (const line of Object.values(OVERLAY)) expect(sent).toContain(line);
  });

  it('a JSON prompt that lost a line gets it as a text field, still valid JSON', async () => {
    const h = harness({
      enhanced: { prompt: JSON.stringify({ scene: 'a sale poster' }) },
    });
    await h.service.generate(branded);
    const sent = (
      h.client.generate.mock.calls[0] as unknown as [{ prompt: string }]
    )[0].prompt;
    expect(JSON.parse(sent)).toEqual({
      scene: 'a sale poster',
      text: [OVERLAY.headline, OVERLAY.subline, OVERLAY.cta],
    });
  });

  it.each([
    ['headline', { headline: 'x'.repeat(81) }],
    ['subline', { headline: 'Hi', subline: 'x'.repeat(141) }],
    ['call to action', { headline: 'Hi', cta: 'x'.repeat(41) }],
  ])('a %s over its cap is refused, never cut', async (label, overlayText) => {
    const h = harness();
    const out = await h.service.generate({ ...branded, overlayText });
    expect(out).toMatchObject({ ok: false, code: 'invalid' });
    expect((out as { message: string }).message).toContain(label);
    expect(h.client.generate).not.toHaveBeenCalled();
  });

  it('includeLogo: the brand logo is input_image_0, priced as a reference', async () => {
    const h = harness({
      kitLogoUrl: 'https://media.example.com/logo.png',
      enhanced: { aspect: 'portrait' },
    });
    const logo = await pngOf('#ff0000');
    const product = await pngOf('#00ff00');
    const fetched: string[] = [];
    h.service.fetchReference = jest.fn((url: string) => {
      fetched.push(url);
      return Promise.resolve(
        new Response(
          new Uint8Array(url.endsWith('logo.png') ? logo : product),
          { status: 200 },
        ),
      );
    });
    const out = await h.service.generate({
      ...branded,
      includeLogo: true,
      referenceImageUrls: ['https://cdn.example.com/mug.png'],
    });

    expect(fetched).toEqual([
      'https://media.example.com/logo.png',
      'https://cdn.example.com/mug.png',
    ]);
    const { references } = (
      h.client.generate.mock.calls[0] as unknown as [{ references: Buffer[] }]
    )[0];
    expect(references).toHaveLength(2);
    expect(references[0].equals(await toReferencePng(logo, 511))).toBe(true);
    expect(references[1].equals(await toReferencePng(product, 511))).toBe(true);
    expect(h.enhancer.enhance).toHaveBeenCalledWith(
      expect.objectContaining({ logoReference: true, referenceCount: 2 }),
    );
    expect(out).not.toHaveProperty('logoMissing');
    expect(h.charges[0].tokensUsed).toBe(1296 + 2 * 110);
  });

  it('includeLogo with no logo in the kit: made anyway, logoMissing reported', async () => {
    const h = harness();
    const out = await h.service.generate({ ...branded, includeLogo: true });
    expect(out).toMatchObject({ ok: true, logoMissing: true });
    expect(
      (
        h.client.generate.mock.calls[0] as unknown as [{ references: Buffer[] }]
      )[0].references,
    ).toHaveLength(0);
    expect(h.enhancer.enhance).toHaveBeenCalledWith(
      expect.objectContaining({ logoReference: false }),
    );
  });

  it('a logo that will not load is skipped silently and reported', async () => {
    const h = harness({ kitLogoUrl: 'https://media.example.com/logo.png' });
    h.service.fetchReference = jest.fn(() =>
      Promise.resolve(new Response('nope', { status: 404 })),
    );
    const out = await h.service.generate({ ...branded, includeLogo: true });
    expect(out).toMatchObject({ ok: true, logoMissing: true });
  });

  it('the logo takes a slot: four more references are refused', async () => {
    const h = harness({ kitLogoUrl: 'https://media.example.com/logo.png' });
    const out = await h.service.generate({
      ...branded,
      includeLogo: true,
      referenceImageUrls: [1, 2, 3, 4].map((i) => `https://x.example/${i}.png`),
    });
    expect(out).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('branded with dev unaffordable refuses: no klein fallback for text', async () => {
    const h = harness({ balance: 500 });
    const out = await h.service.generate(branded);
    expect(out).toMatchObject({ ok: false, code: 'credits' });
    expect(h.client.generate).not.toHaveBeenCalled();
  });

  it('simple is unchanged: no overlay, no logo, no style sent', async () => {
    const h = harness({ kitLogoUrl: 'https://media.example.com/logo.png' });
    await h.service.generate({
      ...base,
      overlayText: OVERLAY,
      includeLogo: true,
    });
    const call = (
      h.enhancer.enhance.mock.calls[0] as unknown as [Record<string, unknown>]
    )[0];
    expect(call).not.toHaveProperty('style');
    expect(call).not.toHaveProperty('overlayText');
    const sent = (
      h.client.generate.mock.calls[0] as unknown as [
        { prompt: string; model: string; references: Buffer[] },
      ]
    )[0];
    expect(sent.prompt).toBe(ENHANCED);
    expect(sent.model).toBe('klein');
    expect(sent.references).toHaveLength(0);
  });
});
