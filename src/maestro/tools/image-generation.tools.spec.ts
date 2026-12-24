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
