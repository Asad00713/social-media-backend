import { createWebTools, citationFor } from './web.tools';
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
