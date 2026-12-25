import { z } from 'zod';
import { createImageGenerationTools } from './image-generation.tools';
import { policyFor } from './tool-policy';
import type { ToolContext } from '../maestro.types';

const ctx: ToolContext = { userId: 'u-1', workspaceId: 'ws-1' };

const IMAGE = {
  url: 'https://media.example.com/ai.png',
  width: 896,
  height: 1120,
  libraryItemId: 'lib-1',
  model: 'flux-2-klein-9b' as const,
  aspect: 'portrait' as const,
};

function tool(result: unknown) {
  const generate = jest.fn(() => Promise.resolve(result));
  const [t] = createImageGenerationTools({ images: { generate } as never });
  return { t, generate };
}

function batchTool(
  result: unknown,
  snapshots: unknown[][] = [],
): {
  t: ReturnType<typeof createImageGenerationTools>[number];
  generateBatch: jest.Mock<
    Promise<unknown>,
    [unknown, ((items: unknown[]) => void)?]
  >;
} {
  const generateBatch = jest.fn(
    (_b: unknown, onProgress?: (items: unknown[]) => void) => {
      for (const s of snapshots) onProgress?.(s);
      return Promise.resolve(result);
    },
  );
  const t = createImageGenerationTools({
    images: { generateBatch } as never,
  }).find((x) => x.name === 'generate_images')!;
  return { t, generateBatch };
}

describe('generate_image', () => {
  it('is an R1 posts:draft write: it only adds a Library item, no card', () => {
    const { t } = tool({ ok: true, image: IMAGE });
    expect(t.name).toBe('generate_image');
    expect(policyFor(t.policy!, {})).toEqual({
      access: 'posts:draft',
      risk: 'R1',
    });
  });

  it("passes the user's words as they are, with the caller's tenant", async () => {
    const { t, generate } = tool({ ok: true, image: IMAGE });
    await t.handler(
      {
        prompt: '  eid sale poster, 30% off  ',
        purpose: 'Instagram post',
        aspect: 'portrait',
        quality: 'high',
        referenceImages: ['https://cdn.example.com/mug.png'],
        exactPrompt: true,
      },
      ctx,
    );
    expect(generate).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      userId: 'u-1',
      prompt: 'eid sale poster, 30% off',
      purpose: 'Instagram post',
      aspect: 'portrait',
      quality: 'high',
      referenceImageUrls: ['https://cdn.example.com/mug.png'],
      exactPrompt: true,
    });
  });

  it('defaults quality to auto and exactPrompt to false', async () => {
    const { t, generate } = tool({ ok: true, image: IMAGE });
    await t.handler({ prompt: 'a cat', aspect: 'wide' }, ctx);
    expect(generate).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      userId: 'u-1',
      prompt: 'a cat',
      quality: 'auto',
      exactPrompt: false,
    });
  });

  it('returns the picture and the user prompt, and nothing else the service added', async () => {
    const { t } = tool({
      ok: true,
      image: { ...IMAGE, enhancedPrompt: 'HIDDEN PIPELINE PROMPT' },
      enhanced: 'HIDDEN PIPELINE PROMPT',
    });
    const out = await t.handler({ prompt: 'eid poster' }, ctx);
    expect(out).toEqual({
      kind: 'generated_image',
      ok: true,
      image: IMAGE,
      prompt: 'eid poster',
    });
    expect(JSON.stringify(out)).not.toContain('HIDDEN');
  });

  it('a failure is ok:false with the message to relay', async () => {
    const { t } = tool({
      ok: false,
      code: 'not_configured',
      message: "Image generation isn't set up on this server yet.",
    });
    const out = await t.handler({ prompt: 'a cat' }, ctx);
    expect(out).toEqual({
      kind: 'generated_image',
      ok: false,
      message: "Image generation isn't set up on this server yet.",
      prompt: 'a cat',
    });
  });

  it('caps references at four and aspects at the size table', () => {
    const { t } = tool({ ok: true, image: IMAGE });
    const schema = z.object(t.inputSchema as Record<string, z.ZodTypeAny>);
    const five = [1, 2, 3, 4, 5].map((i) => `https://x.example/${i}.png`);
    expect(
      schema.safeParse({ prompt: 'x', referenceImages: five }).success,
    ).toBe(false);
    expect(schema.safeParse({ prompt: 'x', aspect: 'wide' }).success).toBe(
      false,
    );
    expect(
      schema.safeParse({ prompt: 'x', aspect: 'story', quality: 'auto' })
        .success,
    ).toBe(true);
  });

  it('tells the model to pass the request as-is, not to elaborate it', () => {
    const { t } = tool({ ok: true, image: IMAGE });
    expect(t.description).toContain('AS THEY SAID IT');
    expect(t.description).toContain('libraryItemId');
  });

  it('a branded call passes style, the overlay text as given, and includeLogo', async () => {
    const { t, generate } = tool({ ok: true, image: IMAGE, logoMissing: true });
    const out = await t.handler(
      {
        prompt: 'eid sale post',
        style: 'branded',
        overlayText: { headline: 'EID SALE — 30% OFF', cta: 'Shop now' },
        includeLogo: true,
      },
      ctx,
    );
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        style: 'branded',
        overlayText: { headline: 'EID SALE — 30% OFF', cta: 'Shop now' },
        includeLogo: true,
      }),
    );
    expect(out).toMatchObject({ ok: true, logoMissing: true });
  });

  it('a simple call sends no branded fields, even if the model passed them', async () => {
    const { t, generate } = tool({ ok: true, image: IMAGE });
    await t.handler(
      {
        prompt: 'a football photo',
        overlayText: { headline: 'GOAL' },
        includeLogo: true,
      },
      ctx,
    );
    const call = (
      generate.mock.calls[0] as unknown as [Record<string, unknown>]
    )[0];
    expect(call).not.toHaveProperty('style');
    expect(call).not.toHaveProperty('overlayText');
    expect(call).not.toHaveProperty('includeLogo');
  });

  it('caps each overlay line in the schema', () => {
    const { t } = tool({ ok: true, image: IMAGE });
    const schema = z.object(t.inputSchema as Record<string, z.ZodTypeAny>);
    const ok = (overlayText: unknown) =>
      schema.safeParse({ prompt: 'x', style: 'branded', overlayText }).success;
    expect(ok({ headline: 'x'.repeat(80) })).toBe(true);
    expect(ok({ headline: 'x'.repeat(81) })).toBe(false);
    expect(ok({ headline: 'Hi', subline: 'x'.repeat(141) })).toBe(false);
    expect(ok({ headline: 'Hi', cta: 'x'.repeat(41) })).toBe(false);
    expect(ok({ headline: '' })).toBe(false);
  });
});

describe('generate_images', () => {
  const IMG = { ...IMAGE, hidden: 'HIDDEN PROMPT' };

  it('is an R1 posts:draft write', () => {
    const { t } = batchTool({ ok: true, items: [] });
    expect(policyFor(t.policy!, {})).toEqual({
      access: 'posts:draft',
      risk: 'R1',
    });
  });

  it('passes one item per image with its own settings, and the shared purpose', async () => {
    const { t, generateBatch } = batchTool({ ok: true, items: [] });
    await t.handler(
      {
        purpose: 'Instagram post',
        items: [
          { prompt: 'a lioness', aspect: 'portrait' },
          {
            prompt: 'sale',
            style: 'branded',
            overlayText: { headline: 'SALE' },
            includeLogo: true,
          },
        ],
      },
      ctx,
    );
    expect(generateBatch.mock.calls[0][0]).toEqual({
      workspaceId: 'ws-1',
      userId: 'u-1',
      purpose: 'Instagram post',
      items: [
        {
          prompt: 'a lioness',
          aspect: 'portrait',
          quality: 'auto',
          exactPrompt: false,
        },
        {
          prompt: 'sale',
          quality: 'auto',
          exactPrompt: false,
          style: 'branded',
          overlayText: { headline: 'SALE' },
          includeLogo: true,
        },
      ],
    });
  });

  it('streams each snapshot as tool_progress data, field by field', async () => {
    const emitProgress = jest.fn();
    const { t } = batchTool({ ok: true, items: [] }, [
      [{ index: 0, prompt: 'a', status: 'queued' }],
      [{ index: 0, prompt: 'a', status: 'done', image: IMG }],
    ]);
    await t.handler({ items: [{ prompt: 'a' }] }, { ...ctx, emitProgress });
    expect(emitProgress.mock.calls).toEqual([
      [
        {
          tool: 'generate_images',
          items: [{ index: 0, prompt: 'a', status: 'queued' }],
        },
      ],
      [
        {
          tool: 'generate_images',
          items: [{ index: 0, prompt: 'a', status: 'done', image: IMAGE }],
        },
      ],
    ]);
  });

  it('works without a progress channel (approval path, bridges)', async () => {
    const { t } = batchTool({ ok: true, items: [] }, [
      [{ index: 0, prompt: 'a', status: 'queued' }],
    ]);
    await expect(t.handler({ items: [{ prompt: 'a' }] }, ctx)).resolves.toEqual(
      {
        kind: 'generated_images',
        ok: true,
        items: [],
      },
    );
  });

  it('returns every item, and nothing the service added', async () => {
    const { t } = batchTool({
      ok: true,
      items: [
        { index: 0, prompt: 'a', ok: true, image: IMG, logoMissing: true },
        { index: 1, prompt: 'b', ok: false, message: 'busy' },
      ],
    });
    const out = await t.handler(
      { items: [{ prompt: 'a' }, { prompt: 'b' }] },
      ctx,
    );
    expect(out).toEqual({
      kind: 'generated_images',
      ok: true,
      items: [
        { index: 0, prompt: 'a', ok: true, image: IMAGE, logoMissing: true },
        { index: 1, prompt: 'b', ok: false, message: 'busy' },
      ],
    });
    expect(JSON.stringify(out)).not.toContain('HIDDEN');
  });

  it('a refused batch is ok:false with no items', async () => {
    const { t } = batchTool({
      ok: false,
      message: 'You have credits for 1 of 3 images',
    });
    expect(await t.handler({ items: [{ prompt: 'a' }] }, ctx)).toEqual({
      kind: 'generated_images',
      ok: false,
      message: 'You have credits for 1 of 3 images',
      items: [],
    });
  });

  it('takes 1 to 4 items', () => {
    const { t } = batchTool({ ok: true, items: [] });
    const schema = z.object(t.inputSchema as Record<string, z.ZodTypeAny>);
    const n = (k: number) =>
      schema.safeParse({
        items: Array.from({ length: k }, () => ({ prompt: 'x' })),
      }).success;
    expect(n(0)).toBe(false);
    expect(n(4)).toBe(true);
    expect(n(5)).toBe(false);
  });
});

describe('selectable: a checkpoint pick', () => {
  it('generate_image carries selectable:true only when asked, and never on a failure', async () => {
    const asked = await tool({ ok: true, image: IMAGE }).t.handler(
      { prompt: 'eid poster', selectable: true },
      ctx,
    );
    expect(asked).toMatchObject({ ok: true, selectable: true });

    for (const value of [undefined, false, 'true', 1]) {
      const out = await tool({ ok: true, image: IMAGE }).t.handler(
        { prompt: 'eid poster', selectable: value },
        ctx,
      );
      expect(out).not.toHaveProperty('selectable');
    }

    const failed = await tool({ ok: false, message: 'busy' }).t.handler(
      { prompt: 'eid poster', selectable: true },
      ctx,
    );
    expect(failed).not.toHaveProperty('selectable');
  });

  it('generate_images carries selectable:true at the top level only', async () => {
    const { t } = batchTool({
      ok: true,
      items: [{ index: 0, prompt: 'a', ok: true, image: IMAGE }],
    });
    const out = (await t.handler(
      { items: [{ prompt: 'a' }], selectable: true },
      ctx,
    )) as { selectable?: true; items: Record<string, unknown>[] };
    expect(out.selectable).toBe(true);
    expect(out.items[0]).not.toHaveProperty('selectable');

    const plain = await batchTool({
      ok: true,
      items: [{ index: 0, prompt: 'a', ok: true, image: IMAGE }],
    }).t.handler({ items: [{ prompt: 'a' }] }, ctx);
    expect(plain).not.toHaveProperty('selectable');
  });

  it('is never forwarded to the image service', async () => {
    const { t, generate } = tool({ ok: true, image: IMAGE });
    await t.handler({ prompt: 'x', selectable: true }, ctx);
    const sent = (generate.mock.calls as unknown[][])[0][0];
    expect(sent).not.toHaveProperty('selectable');
  });

  it('both schemas take it as an optional boolean', () => {
    for (const t of createImageGenerationTools({ images: {} as never })) {
      const shape = t.inputSchema as Record<string, z.ZodTypeAny>;
      expect(shape.selectable).toBeDefined();
      expect(shape.selectable.safeParse(undefined).success).toBe(true);
      expect(shape.selectable.safeParse(true).success).toBe(true);
      expect(shape.selectable.safeParse('yes').success).toBe(false);
    }
  });
});
