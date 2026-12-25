import { z } from 'zod';
import {
  createImageGenerationTools,
  ONE_PICTURE_REFUSAL,
  PICK_INSTRUCTION,
} from './image-generation.tools';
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

  it('a pickable result tells the model to block the step and stop, a plain one does not', async () => {
    const single = await tool({ ok: true, image: IMAGE }).t.handler(
      { prompt: 'cake', selectable: true },
      ctx,
    );
    expect(single).toMatchObject({ instruction: PICK_INSTRUCTION });
    const batch = await batchTool({
      ok: true,
      items: [{ index: 0, prompt: 'a', ok: true, image: IMAGE }],
    }).t.handler({ items: [{ prompt: 'a' }], selectable: true }, ctx);
    expect(batch).toMatchObject({ instruction: PICK_INSTRUCTION });
    expect(PICK_INSTRUCTION).toContain('pick step blocked');
    expect(PICK_INSTRUCTION).toContain('Do not ask a question');
    expect(PICK_INSTRUCTION).toContain('no __FOLLOWUPS__ line');

    const plain = await tool({ ok: true, image: IMAGE }).t.handler(
      { prompt: 'cake' },
      ctx,
    );
    expect(plain).not.toHaveProperty('instruction');
  });

  it('while a long task runs, a picture is pickable even when not asked', async () => {
    const running: ToolContext = {
      ...ctx,
      turn: {
        tainted: false,
        plan: {
          steps: [
            { id: 'img', label: 'Pick an image', status: 'active' },
            { id: 'post', label: 'Create the post', status: 'pending' },
          ],
        },
      },
    };
    // One picture, not asked to be pickable: turned away before anything is
    // spent, with the way to do it right.
    const one = tool({ ok: true, image: IMAGE });
    const refused = await one.t.handler({ prompt: 'cake' }, running);
    expect(refused).toEqual({
      ok: false,
      refused: true,
      message: ONE_PICTURE_REFUSAL,
    });
    expect(one.generate).not.toHaveBeenCalled();
    expect(ONE_PICTURE_REFUSAL).toContain(
      'Call generate_images now with 2-3 items',
    );
    expect(ONE_PICTURE_REFUSAL).toContain(
      'call generate_image again with standalone: true',
    );
    // selectable alone is no way past it any more (live, Haiku used it to
    // make one picture for every post)...
    expect(
      await tool({ ok: true, image: IMAGE }).t.handler(
        { prompt: 'cake', selectable: true },
        running,
      ),
    ).toMatchObject({ refused: true });
    // ...standalone is: exactly one asked for, still the user's pick.
    expect(
      await tool({ ok: true, image: IMAGE }).t.handler(
        { prompt: 'cake', standalone: true },
        running,
      ),
    ).toMatchObject({ selectable: true, instruction: PICK_INSTRUCTION });

    const batch = await batchTool({
      ok: true,
      items: [{ index: 0, prompt: 'a', ok: true, image: IMAGE }],
    }).t.handler({ items: [{ prompt: 'a' }, { prompt: 'a' }] }, running);
    expect(batch).toMatchObject({ selectable: true });
    // A "batch" of one is one option, so no choice: turned away unspent.
    const lone = batchTool({ ok: true, items: [] });
    expect(await lone.t.handler({ items: [{ prompt: 'a' }] }, running)).toEqual(
      { ok: false, refused: true, message: ONE_PICTURE_REFUSAL },
    );
    expect(lone.generateBatch).not.toHaveBeenCalled();

    // The last reply left the task open and this turn drew no plan: a
    // picture is still asked to be 2-3 options (the task may be carried on
    // unticked)...
    const open: ToolContext = {
      ...ctx,
      turn: { tainted: false, priorPlan: running.turn!.plan },
    };
    const first = tool({ ok: true, image: IMAGE });
    expect(await first.t.handler({ prompt: 'a cat' }, open)).toMatchObject({
      refused: true,
    });
    expect(first.generate).not.toHaveBeenCalled();
    // ...and when the user moved on ("make an image of a cat"), standalone
    // makes exactly one ordinary picture: not pickable, one image spent.
    const cat = tool({ ok: true, image: IMAGE });
    const made = await cat.t.handler(
      { prompt: 'a cat', standalone: true },
      open,
    );
    expect(made).toMatchObject({ kind: 'generated_image', ok: true });
    expect(made).not.toHaveProperty('selectable');
    expect(cat.generate).toHaveBeenCalledTimes(1);
    // A batch in that turn is not made pickable by the old plan either.
    const cats = await batchTool({
      ok: true,
      items: [{ index: 0, prompt: 'a', ok: true, image: IMAGE }],
    }).t.handler({ items: [{ prompt: 'a' }, { prompt: 'b' }] }, open);
    expect(cats).not.toHaveProperty('selectable');

    // No plan anywhere: an ordinary picture, nothing refused.
    const plain = await tool({ ok: true, image: IMAGE }).t.handler(
      { prompt: 'a cat' },
      { ...ctx, turn: { tainted: false } },
    );
    expect(plain).toMatchObject({ kind: 'generated_image', ok: true });
    expect(plain).not.toHaveProperty('selectable');

    // A finished plan is no task: a plain picture stays plain.
    const finished: ToolContext = {
      ...ctx,
      turn: {
        tainted: false,
        plan: { steps: [{ id: 'a', label: 'Done', status: 'done' }] },
      },
    };
    expect(
      await tool({ ok: true, image: IMAGE }).t.handler(
        { prompt: 'cake' },
        finished,
      ),
    ).not.toHaveProperty('selectable');
  });

  it('steers a picture for a post to 2-3 pickable options', () => {
    const [single, batch] = createImageGenerationTools({ images: {} as never });
    expect(single.description).toContain(
      'For a POST (a plan is running), do not use this: use generate_images with 2-3 items and selectable: true',
    );
    const selectable = (single.inputSchema as Record<string, z.ZodTypeAny>)
      .selectable;
    expect(selectable.description).toContain(
      'ALWAYS for a picture that will go in a post',
    );
    expect(selectable.description).toContain(
      'never compose the post before they pick',
    );
    expect(batch.name).toBe('generate_images');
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
