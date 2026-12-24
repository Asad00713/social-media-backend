import { z } from 'zod';
import type { TavilyService } from '../../ai/services/tavily.service';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * The turn's URL -> citation number map, kept on `ctx.turn` so the numbers
 * continue across every web_search call of one turn. A ctx with no turn
 * (a spec, a hand-built context) numbers this call alone.
 */
function citationRegistry(ctx: ToolContext): Map<string, number> {
  if (!ctx.turn) return new Map();
  ctx.turn.webCitations ??= new Map();
  return ctx.turn.webCitations;
}

/**
 * The citation number of a source: the one it already has this turn, or the
 * next free one. 1-based. Keyed by the URL as the search returned it, minus
 * a trailing fragment, so the same page found twice keeps its number.
 */
export function citationFor(
  registry: Map<string, number>,
  url: string,
): number {
  const key = String(url ?? '')
    .trim()
    .replace(/#.*$/, '');
  const known = registry.get(key);
  if (known !== undefined) return known;
  const next = registry.size + 1;
  registry.set(key, next);
  return next;
}

export function createWebTools(tavily: TavilyService): AgentToolDefinition[] {
  return [
    {
      name: 'web_search',
      description: `Search the live web. USE IT WHENEVER: the user says to search / google / look something up (always, even if you think you know); the answer could have changed since your training cutoff (news, prices, releases, "latest", "current", "today", this year, "did X happen yet"); a platform fact that moves and platform_requirements does not answer (API or policy changes, a new format, news about a network; for caption/media limits call platform_requirements first); a person, product, company, tool or term you cannot confidently place; or the user wants a picture of a real-world subject (type: "images"). DO NOT use it for the user's own workspace data (other tools cover posts, channels, campaigns, inbox, library, schedule), for writing captions or hashtags, or for stable general knowledge. Search before answering, never after. Returns source results (and optionally web images). Each result carries a \`citation\` number: summarise in your own words and cite a fact with that number in brackets, e.g. [3], right after the claim. Numbers continue across searches in one turn; use only numbers a result gave you. The UI shows the sources. IMPORTANT: web images are NOT licensed for publishing; for post images use search_media (Unsplash/Pexels) instead, and tell the user so.`,
      inputSchema: {
        query: z.string().describe('The web search query.'),
        type: z
          .enum(['info', 'images', 'any'])
          .optional()
          .describe(
            '"info" for answers (default), "images" to show web images, "any" for both.',
          ),
        maxResults: z
          .number()
          .optional()
          .describe('Max text results (1-8). Default 5.'),
      },
      handler: async (args, ctx) => {
        const query = String(args.query || '').trim();
        const type = (['info', 'images', 'any'] as const).includes(
          args.type as 'info' | 'images' | 'any',
        )
          ? (args.type as 'info' | 'images' | 'any')
          : 'info';
        const maxResults = Math.min(
          Math.max(Number(args.maxResults) || 5, 1),
          8,
        );
        const includeImages = type === 'images' || type === 'any';

        const resp = await tavily.search(query, {
          maxResults,
          includeImages,
          searchDepth: 'basic',
        });

        const citations = citationRegistry(ctx);
        const results = resp.results.slice(0, maxResults).map((r) => ({
          title: r.title,
          url: r.url,
          content: (r.content || '').slice(0, 300),
          citation: citationFor(citations, r.url),
        }));

        const images = includeImages
          ? resp.images
              .filter((im) => im.url)
              .slice(0, 6)
              .map((im, i) => ({
                id: `web-img-${i}`,
                type: 'image' as const,
                source: 'web' as const,
                thumbnailUrl: im.url,
                fullUrl: im.url,
                width: 0,
                height: 0,
                alt: im.description || '',
                photographer: domainOf(im.url),
                sourceUrl: im.url,
              }))
          : [];

        return { kind: 'web' as const, query, results, images };
      },
    },
  ];
}
