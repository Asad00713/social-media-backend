import {
  ImageGenerationService,
  NOT_CONFIGURED_MESSAGE,
  reservationFor,
  variationsOf,
  type BatchImageItem,
  type BatchItemStatus,
} from './image-generation.service';
import { ImageProviderError } from './workers-ai-image.client';
import type { EnhanceInput, EnhancedPrompt } from './image-prompt-enhancer';

const HIDDEN = 'HIDDEN-ENHANCED';

interface Opts {
  /** The credit balance every check is measured against (and charges reduce). */
  balance?: number;
  monthlyLimit?: number;
  /** What the enhancer picks, per prompt. */
  pick?: (input: EnhanceInput) => Partial<EnhancedPrompt>;
  /** Prompts whose Cloudflare call fails. */
  failing?: string[];
  /** Hold every Cloudflare call until released. */
  manual?: boolean;
}

function harness(o: Opts = {}) {
  let balance = o.balance ?? 100_000;
  let inFlight = 0;
  let maxInFlight = 0;
  const started: string[] = [];
  const releases: Array<() => void> = [];
  const client = {
    isConfigured: () => true,
    generate: jest.fn(async (req: { prompt: string; model: string }) => {
      const prompt = req.prompt.replace(`${HIDDEN}:`, '');
      started.push(prompt);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (o.manual) await new Promise<void>((r) => releases.push(r));
        else await new Promise((r) => setTimeout(r, 2));
        if (o.failing?.some((f) => prompt.startsWith(f))) {
          throw new ImageProviderError('busy', 'HTTP 429');
        }
        return Buffer.from(`png:${prompt}`);
      } finally {
        inFlight -= 1;
      }
    }),
  };
  const enhancer = {
    enhance: jest.fn(
      (input: EnhanceInput): Promise<EnhancedPrompt> =>
        Promise.resolve({
          prompt: `${HIDDEN}:${input.prompt}`,
          model: 'klein',
          aspect: input.aspect ?? 'square',
          reason: '',
          enhanced: true,
          inputTokens: 1,
          outputTokens: 1,
          ...o.pick?.(input),
        }),
    ),
  };
  const charges: Array<{ operation: string; tokens: number }> = [];
  const tokens = {
    checkTokens: jest.fn((_ws: string, _op: string, required: number) =>
      Promise.resolve({
        hasAccess: balance >= required,
        tokensAvailable: balance,
        monthlyLimit: o.monthlyLimit ?? 5000,
        limitedBy: balance >= required ? null : 'monthly',
        message:
          (o.monthlyLimit ?? 5000) === 0
            ? 'Your plan does not include AI features. Please upgrade to Pro or Max.'
            : 'Insufficient tokens.',
      }),
    ),
    executeWithTokens: jest.fn(
      async (
        _ws: string,
        _u: string,
        operation: string,
        _p: string | undefined,
        _s: string,
        run: () => Promise<{ result: unknown; tokensUsed: number }>,
        opts: { tokensRequired: number },
      ) => {
        if (balance < opts.tokensRequired) throw new Error('over budget');
        const out = await run();
        balance -= out.tokensUsed;
        charges.push({ operation, tokens: out.tokensUsed });
        return { result: out.result, usage: {} };
      },
    ),
  };
  let n = 0;
  const ingest = {
    ingestBuffer: jest.fn(() => {
      n += 1;
      return Promise.resolve({
        upload: {
          secureUrl: `https://cdn.example/${n}.png`,
          width: 1,
          height: 1,
        },
        libraryItem: { id: `lib-${n}` },
      });
    }),
  };
  const service = new ImageGenerationService(
    client as never,
    enhancer as never,
    tokens as never,
    ingest as never,
    { assertCanStore: jest.fn().mockResolvedValue(undefined) } as never,
    { get: jest.fn().mockResolvedValue({ colors: [], logo: null }) } as never,
  );
  return {
    service,
    client,
    enhancer,
    tokens,
    charges,
    started,
    releases,
    get balance() {
      return balance;
    },
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

const items = (...prompts: string[]): BatchImageItem[] =>
  prompts.map((prompt) => ({ prompt }));

const batch = (list: BatchImageItem[]) => ({
  workspaceId: 'ws-1',
  userId: 'u-1',
  items: list,
});

describe('generateBatch: credits are all or nothing', () => {
  it('refuses the whole batch before anything runs, saying how many fit', async () => {
    const h = harness({ balance: 650 }); // 300 each: 2 of 3 fit
    const out = await h.service.generateBatch(
      batch(items('a lioness', 'a husky', 'a summit')),
    );
    expect(out).toEqual({
      ok: false,
      message: expect.stringContaining(
        'You have credits for 2 of 3 images',
      ) as unknown as string,
    });
    expect(h.enhancer.enhance).not.toHaveBeenCalled();
    expect(h.client.generate).not.toHaveBeenCalled();
    expect(h.charges).toHaveLength(0);
  });

  it('prices each item at its own model, tiles and references', () => {
    expect(reservationFor({ workspaceId: 'w', userId: 'u', prompt: 'x' })).toBe(
      300,
    );
    // Dev-only without an aspect yet: the dearest (6-tile) dev size.
    expect(
      reservationFor({
        workspaceId: 'w',
        userId: 'u',
        prompt: 'x',
        quality: 'high',
      }),
    ).toBe(1296);
    expect(
      reservationFor({
        workspaceId: 'w',
        userId: 'u',
        prompt: 'x',
        style: 'branded',
        aspect: 'square',
        includeLogo: true,
      }),
    ).toBe(870 + 110);
  });

  it('a dev-only item counts at its dev price in the pre-check', async () => {
    const h = harness({ balance: 300 + 1295 });
    const out = await h.service.generateBatch(
      batch([{ prompt: 'a' }, { prompt: 'b', quality: 'high' }]),
    );
    expect(out.ok).toBe(false);
    expect(h.client.generate).not.toHaveBeenCalled();
  });

  it('a plan without AI keeps its own message', async () => {
    const h = harness({ balance: 0, monthlyLimit: 0 });
    const out = await h.service.generateBatch(batch(items('a', 'b')));
    expect(out).toEqual({
      ok: false,
      message:
        'Your plan does not include AI features. Please upgrade to Pro or Max.',
    });
  });

  it('an auto dev pick takes spare credits only; without them it runs on klein, so no item goes short', async () => {
    const h = harness({ balance: 600, pick: () => ({ model: 'dev' }) });
    const out = await h.service.generateBatch(batch(items('a', 'b')));
    expect(out.ok && out.items.every((i) => i.ok)).toBe(true);
    expect(h.charges.map((c) => c.operation)).toEqual([
      'image_generation_klein',
      'image_generation_klein',
    ]);
    expect(h.balance).toBe(0);
  });

  it('with spare credits for one upgrade, exactly one item gets dev', async () => {
    const h = harness({ balance: 600 + 570, pick: () => ({ model: 'dev' }) });
    const out = await h.service.generateBatch(batch(items('a', 'b')));
    expect(out.ok && out.items.every((i) => i.ok)).toBe(true);
    expect(
      h.charges.filter((c) => c.operation === 'image_generation_dev'),
    ).toHaveLength(1);
    expect(h.balance).toBeGreaterThanOrEqual(0);
  });

  it('charges each image after its save, at what it cost', async () => {
    const h = harness();
    await h.service.generateBatch(
      batch([
        { prompt: 'a' },
        { prompt: 'b', quality: 'high', aspect: 'square' },
      ]),
    );
    expect(h.charges).toEqual(
      expect.arrayContaining([
        { operation: 'image_generation_klein', tokens: 300 },
        { operation: 'image_generation_dev', tokens: 870 },
      ]),
    );
  });

  it('refuses an empty or oversized batch, and an unconfigured server', async () => {
    const h = harness();
    expect((await h.service.generateBatch(batch([]))).ok).toBe(false);
    expect(
      (await h.service.generateBatch(batch(items('1', '2', '3', '4', '5')))).ok,
    ).toBe(false);
    const off = harness();
    (off.client as { isConfigured: () => boolean }).isConfigured = () => false;
    expect(await off.service.generateBatch(batch(items('a')))).toEqual({
      ok: false,
      message: NOT_CONFIGURED_MESSAGE,
    });
  });
});

describe('generateBatch: running', () => {
  it('never has more than 2 images in flight, and starts them first come first served', async () => {
    const h = harness({ manual: true });
    const done = h.service.generateBatch(batch(items('p0', 'p1', 'p2', 'p3')));
    const settle = () => new Promise((r) => setTimeout(r, 10));
    await settle();
    expect(h.started).toEqual(['p0', 'p1']);
    h.releases.shift()!();
    await settle();
    expect(h.started).toEqual(['p0', 'p1', 'p2']);
    while (h.releases.length || h.started.length < 4) {
      h.releases.shift()?.();
      await settle();
    }
    await done;
    expect(h.maxInFlight).toBe(2);
  });

  it('each item goes queued -> generating -> done or failed, a full snapshot every time', async () => {
    const h = harness({ failing: ['b'] });
    const snapshots: BatchItemStatus[][] = [];
    await h.service.generateBatch(batch(items('a', 'b', 'c')), (s) =>
      snapshots.push(s),
    );
    expect(snapshots.every((s) => s.length === 3)).toBe(true);
    const sequence = (index: number) =>
      snapshots
        .map((s) => s[index].status)
        .filter((st, i, all) => i === 0 || st !== all[i - 1]);
    expect(sequence(0)).toEqual(['queued', 'generating', 'done']);
    expect(sequence(1)).toEqual(['queued', 'generating', 'failed']);
    expect(sequence(2)).toEqual(['queued', 'generating', 'done']);
    // The first snapshot is all queued; the last has every outcome.
    expect(snapshots[0].map((s) => s.status)).toEqual([
      'queued',
      'queued',
      'queued',
    ]);
    const last = snapshots[snapshots.length - 1];
    expect(last[0].image?.url).toMatch(/^https:\/\/cdn\.example\//);
    expect(last[1].message).toContain('busy');
    expect(JSON.stringify(snapshots)).not.toContain(HIDDEN);
  });

  it('one failing image does not stop the others, and is not charged', async () => {
    const h = harness({ failing: ['b'] });
    const out = await h.service.generateBatch(batch(items('a', 'b', 'c')));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.items.map((i) => [i.index, i.prompt, i.ok])).toEqual([
      [0, 'a', true],
      [1, 'b', false],
      [2, 'c', true],
    ]);
    expect(out.items[1].message).toBeTruthy();
    expect(h.charges).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain(HIDDEN);
  });

  it('a listener that throws does not fail the batch', async () => {
    const h = harness();
    const out = await h.service.generateBatch(batch(items('a', 'b')), () => {
      throw new Error('boom');
    });
    expect(out.ok).toBe(true);
  });
});

describe('generateBatch: variations', () => {
  it('a repeated prompt tells the enhancer it is take k of n', async () => {
    const h = harness();
    await h.service.generateBatch(
      batch(items('a red bicycle', 'A red  bicycle', 'a cat', 'a red bicycle')),
    );
    const calls = h.enhancer.enhance.mock.calls.map(([i]) => [
      i.prompt,
      i.variation,
    ]);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['a red bicycle', { index: 1, total: 3 }],
        ['A red  bicycle', { index: 2, total: 3 }],
        ['a red bicycle', { index: 3, total: 3 }],
        ['a cat', undefined],
      ]),
    );
  });

  it('variationsOf leaves unique prompts alone', () => {
    expect(variationsOf([{ prompt: 'a' }, { prompt: 'b' }])).toEqual([
      undefined,
      undefined,
    ]);
  });
});
