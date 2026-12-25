import {
  CANDIDATES_PER_QUERY,
  citationFor,
  createWebTools,
  DEFAULT_RESULTS,
  diversify,
  fuseResults,
  PER_DOMAIN_CAP,
  siteOf,
  sourceKey,
} from './web.tools';
import type { TavilyService } from '../../ai/services/tavily.service';
import type { ToolContext } from '../maestro.types';

/** A Tavily that answers each query with the given URLs. */
function tavily(answers: Record<string, string[]>) {
  return {
    search: jest.fn((query: string) =>
      Promise.resolve({
        results: (answers[query] ?? []).map((url) => ({
          title: `Title of ${url}`,
          url,
          content: 'snippet',
        })),
        images: [],
      }),
    ),
  } as unknown as TavilyService;
}

function turnCtx(): ToolContext {
  return { userId: 'u1', workspaceId: 'ws1', turn: { tainted: false } };
}

type Results = { results: { url: string; citation: number }[] };

async function search(
  t: TavilyService,
  ctx: ToolContext,
  query: string,
): Promise<{ url: string; citation: number }[]> {
  const [tool] = createWebTools(t);
  const out = (await tool.handler({ query }, ctx)) as Results;
  return out.results.map(({ url, citation }) => ({ url, citation }));
}

describe('web_search citations', () => {
  const t = tavily({
    first: ['https://a.example/1', 'https://b.example/2'],
    second: [
      'https://c.example/3',
      'https://a.example/1',
      'https://d.example/4',
    ],
    fragment: ['https://b.example/2#section'],
  });

  it('numbers results from 1, in the order they came back', async () => {
    expect(await search(t, turnCtx(), 'first')).toEqual([
      { url: 'https://a.example/1', citation: 1 },
      { url: 'https://b.example/2', citation: 2 },
    ]);
  });

  it('continues across calls in one turn; a URL seen before keeps its number', async () => {
    const ctx = turnCtx();
    await search(t, ctx, 'first');
    expect(await search(t, ctx, 'second')).toEqual([
      { url: 'https://c.example/3', citation: 3 },
      { url: 'https://a.example/1', citation: 1 },
      { url: 'https://d.example/4', citation: 4 },
    ]);
    // The same page under a #fragment is the same source.
    expect(await search(t, ctx, 'fragment')).toEqual([
      { url: 'https://b.example/2#section', citation: 2 },
    ]);
  });

  it('a new turn starts again at 1', async () => {
    await search(t, turnCtx(), 'first');
    expect((await search(t, turnCtx(), 'second'))[0].citation).toBe(1);
  });

  it('every number in a turn is unique to one URL (no two sources share one)', async () => {
    const ctx = turnCtx();
    const all = [
      ...(await search(t, ctx, 'first')),
      ...(await search(t, ctx, 'second')),
    ];
    const byNumber = new Map<number, Set<string>>();
    for (const r of all) {
      byNumber.set(
        r.citation,
        (byNumber.get(r.citation) ?? new Set()).add(r.url),
      );
    }
    for (const urls of byNumber.values()) expect(urls.size).toBe(1);
    expect([...byNumber.keys()].sort()).toEqual([1, 2, 3, 4]);
  });

  it('citationFor is 1-based and stable', () => {
    const reg = new Map<string, number>();
    expect(citationFor(reg, 'https://x')).toBe(1);
    expect(citationFor(reg, 'https://y')).toBe(2);
    expect(citationFor(reg, 'https://x')).toBe(1);
  });
});

describe('web_search diversity', () => {
  interface Call {
    query: string;
    opts: {
      maxResults?: number;
      excludeDomains?: string[];
      includeImages?: boolean;
      timeRange?: string;
    };
  }

  /**
   * A Tavily that answers each query with the given URLs (best first) and,
   * when sites are excluded, drops theirs — the way `exclude_domains` does.
   */
  function fakeTavily(answers: Record<string, string[]>, fail: string[] = []) {
    const calls: Call[] = [];
    const t = {
      search: jest.fn((query: string, opts: Call['opts'] = {}) => {
        calls.push({ query, opts });
        if (fail.includes(query)) return Promise.reject(new Error('down'));
        const excluded = opts.excludeDomains ?? [];
        const urls = (answers[query] ?? []).filter(
          (u) => !excluded.some((d) => new URL(u).hostname.endsWith(d)),
        );
        return Promise.resolve({
          query,
          results: urls.slice(0, opts.maxResults ?? 5).map((url, i) => ({
            title: `Title of ${url}`,
            url,
            content: 'snippet',
            score: 1 - i / 100,
          })),
          images: opts.includeImages
            ? [{ url: 'https://img.example/1.jpg' }]
            : [],
          searchedAt: '',
          responseTime: 0,
        });
      }),
    };
    return { t: t as unknown as TavilyService, calls };
  }

  async function webSearch(
    t: TavilyService,
    args: Record<string, unknown>,
    ctx: ToolContext = turnCtx(),
  ) {
    const [tool] = createWebTools(t);
    return (await tool.handler(args, ctx)) as {
      query: string;
      results: { url: string; citation: number }[];
      images: unknown[];
    };
  }

  const MEAN = (n: number) => `https://blog.mean.ceo/post-${n}`;

  it('the live bug: one site filling the pool is capped at 2 and the rest come from other sites', async () => {
    const { t, calls } = fakeTavily({
      'social media trends this week': [
        ...[1, 2, 3, 4, 5, 6, 7, 8].map(MEAN),
        'https://mean.ceo/about',
        'https://www.socialmediatoday.com/trends',
        'https://later.com/blog/trends',
        'https://sproutsocial.com/insights/trends',
        'https://hootsuite.com/research/trends',
        'https://buffer.com/resources/trends',
      ],
    });

    const out = await webSearch(t, { query: 'social media trends this week' });

    const sites = out.results.map((r) => siteOf(r.url));
    expect(out.results).toHaveLength(DEFAULT_RESULTS);
    // The invariant: no site more than PER_DOMAIN_CAP times (subdomains
    // count with their root).
    for (const site of new Set(sites)) {
      expect(sites.filter((s) => s === site).length).toBeLessThanOrEqual(
        PER_DOMAIN_CAP,
      );
    }
    expect(new Set(sites).size).toBeGreaterThanOrEqual(DEFAULT_RESULTS - 1);
    // Fetched a wide pool, not just the top few.
    expect(calls[0].opts.maxResults).toBe(CANDIDATES_PER_QUERY);
  });

  it('fans out: the model query and its angles run in parallel, deduped, at most 3', async () => {
    const { t, calls } = fakeTavily({
      a: ['https://one.example/1'],
      b: ['https://two.example/1'],
      c: ['https://three.example/1'],
      d: ['https://four.example/1'],
    });

    const out = await webSearch(t, {
      query: 'a',
      queries: ['b', ' A ', 'c', 'd'],
    });

    expect(calls.map((c) => c.query)).toEqual(['a', 'b', 'c']);
    expect(out.results.map((r) => r.url).sort()).toEqual([
      'https://one.example/1',
      'https://three.example/1',
      'https://two.example/1',
    ]);
    // The tool result keeps its shape: the model's query, not the list.
    expect(out.query).toBe('a');
  });

  it('a page found by two queries appears once and ranks first (fusion)', async () => {
    const { t } = fakeTavily({
      a: ['https://x.example/1', 'https://shared.example/p#top'],
      b: ['https://y.example/1', 'https://shared.example/p'],
    });

    const out = await webSearch(t, { query: 'a', queries: ['b'] });

    const urls = out.results.map((r) => sourceKey(r.url));
    expect(urls.filter((u) => u === 'https://shared.example/p')).toHaveLength(
      1,
    );
    expect(urls[0]).toBe('https://shared.example/p');
    expect(new Set(urls).size).toBe(urls.length);
  });

  it('interleaves: every site once before any site twice', async () => {
    const { t } = fakeTavily({
      q: [
        'https://a.example/1',
        'https://a.example/2',
        'https://b.example/1',
        'https://b.example/2',
        'https://c.example/1',
      ],
    });

    const out = await webSearch(t, { query: 'q', maxResults: 5 });

    expect(out.results.map((r) => r.url)).toEqual([
      'https://a.example/1',
      'https://b.example/1',
      'https://c.example/1',
      'https://a.example/2',
      'https://b.example/2',
    ]);
  });

  it('runs the exclude-domains backfill when one site crowds the whole pool', async () => {
    const answers: Record<string, string[]> = {
      q: [
        ...Array.from({ length: 12 }, (_, i) => MEAN(i)),
        'https://other.example/1',
      ],
    };
    const { t, calls } = fakeTavily(answers);

    const out = await webSearch(t, { query: 'q' });

    expect(calls).toHaveLength(2);
    expect(calls[1].query).toBe('q');
    expect(calls[1].opts.excludeDomains).toEqual(
      expect.arrayContaining(['mean.ceo', 'blog.mean.ceo']),
    );
    const sites = out.results.map((r) => siteOf(r.url));
    expect(sites.filter((s) => s === 'mean.ceo')).toHaveLength(2);
    expect(sites).toContain('other.example');
  });

  it('no backfill when the list is already full', async () => {
    const { t, calls } = fakeTavily({
      q: Array.from({ length: 10 }, (_, i) => `https://s${i}.example/1`),
    });
    await webSearch(t, { query: 'q' });
    expect(calls).toHaveLength(1);
  });

  it('citations stay stable across calls in a turn, after the merge', async () => {
    const { t } = fakeTavily({
      first: ['https://a.example/1', 'https://b.example/1'],
      second: ['https://c.example/1', 'https://a.example/1'],
      angle: ['https://d.example/1', 'https://b.example/1#x'],
    });
    const ctx = turnCtx();

    const one = await webSearch(t, { query: 'first' }, ctx);
    const two = await webSearch(
      t,
      { query: 'second', queries: ['angle'] },
      ctx,
    );

    const numberOf = new Map<string, number>();
    for (const r of [...one.results, ...two.results]) {
      const key = sourceKey(r.url);
      if (numberOf.has(key)) expect(r.citation).toBe(numberOf.get(key));
      numberOf.set(key, r.citation);
    }
    // a and b kept 1 and 2; the new pages got the next numbers, once each.
    expect(numberOf.get('https://a.example/1')).toBe(1);
    expect(numberOf.get('https://b.example/1')).toBe(2);
    expect([...numberOf.values()].sort()).toEqual([1, 2, 3, 4]);
  });

  it('one failed angle does not fail the call; all failing does', async () => {
    const { t } = fakeTavily({ a: ['https://one.example/1'] }, ['b']);
    const out = await webSearch(t, { query: 'a', queries: ['b'] });
    expect(out.results.map((r) => r.url)).toEqual(['https://one.example/1']);

    const { t: down } = fakeTavily({}, ['a', 'b']);
    await expect(
      webSearch(down, { query: 'a', queries: ['b'] }),
    ).rejects.toThrow('down');
  });

  it('images come from the model query only; recency is passed through', async () => {
    const { t, calls } = fakeTavily({ a: [], b: [] });
    const out = await webSearch(t, {
      query: 'a',
      queries: ['b'],
      type: 'any',
      recency: 'week',
    });
    expect(calls.map((c) => c.opts.includeImages)).toEqual([true, false]);
    expect(calls.every((c) => c.opts.timeRange === 'week')).toBe(true);
    expect(out.images).toHaveLength(1);
  });

  it('siteOf groups subdomains with their root, and keeps country second levels', () => {
    expect(siteOf('https://blog.mean.ceo/x')).toBe('mean.ceo');
    expect(siteOf('https://www.mean.ceo/')).toBe('mean.ceo');
    expect(siteOf('https://news.bbc.co.uk/a')).toBe('bbc.co.uk');
    expect(siteOf('https://example.com')).toBe('example.com');
    expect(siteOf('not a url')).toBe('');
  });

  it('diversify never exceeds the cap or the limit', () => {
    const ranked = fuseResults([
      Array.from({ length: 20 }, (_, i) => ({
        title: '',
        url: `https://s${i % 3}.example/${i}`,
        content: '',
        score: 1,
      })),
    ]);
    for (const limit of [1, 3, 6, 8]) {
      const picked = diversify(ranked, limit);
      expect(picked.length).toBe(Math.min(limit, 3 * PER_DOMAIN_CAP));
      const count = new Map<string, number>();
      for (const p of picked) count.set(p.site, (count.get(p.site) ?? 0) + 1);
      for (const n of count.values()) {
        expect(n).toBeLessThanOrEqual(PER_DOMAIN_CAP);
      }
    }
  });
});
