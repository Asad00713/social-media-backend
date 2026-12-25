import { z } from 'zod';
import type {
  TavilySearchResponse,
  TavilySearchResult,
  TavilyService,
} from '../../ai/services/tavily.service';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';

/**
 * web_search: several queries in parallel, merged into a short list that
 * draws on several sites.
 *
 * Hand-rolled (product-specific): the merge rules are ours; Tavily does the
 * searching. No maintained package does query fusion + per-site caps for a
 * search API's results, and the parts are small.
 *
 * Why: one Tavily query keeping its top 5 can return five pages of ONE site
 * (in production all five came from blog.mean.ceo), and the answer then
 * repeats one blog. What the answer engines do instead (researched
 * 2026-12-25):
 *   - Query fan-out. Google's AI Mode issues several related searches and
 *     merges them; ChatGPT search "rewrites your query into one or more
 *     targeted queries" (~1.6 per searching answer, per Ahrefs); Perplexity
 *     Pro generates a list of queries per step and filters the merged pool.
 *     Here the model writes the extra angles itself (`queries`), in the tool
 *     call it is already making — no extra model call, and better rewrites
 *     than a fixed rule could make.
 *   - A per-site cap. Google's 2019 site-diversity change: usually no more
 *     than two results from one site in the top results, subdomains counted
 *     with their root. Same here: at most 2 per site.
 *   - Fusion. The lists are merged by reciprocal rank fusion (Cormack et al.,
 *     SIGIR 2009) — robust across lists whose scores are not comparable, and
 *     a page that several queries found rises.
 * On top: when the cap leaves the list short because one or two sites
 * crowded the pool, ONE more search runs with those sites excluded
 * (Tavily `exclude_domains`), so the answer still gets other sources.
 *
 * Cost: Tavily basic search is 1 credit per request, whatever `max_results`
 * is. Before: 1 credit and one round trip. Now: 1 credit per query (1-3, in
 * parallel, so about one round trip) plus 1 for the backfill when it runs
 * (one more round trip, only then).
 */

/** At most this many queries per call: the model's query plus two angles. */
export const MAX_QUERIES = 3;
/** Candidates fetched per query (Tavily allows up to 20). */
export const CANDIDATES_PER_QUERY = 12;
/** No more than this many results from one site. */
export const PER_DOMAIN_CAP = 2;
export const DEFAULT_RESULTS = 6;
export const MAX_RESULTS = 8;
/** Reciprocal rank fusion's constant (the paper's 60). */
const RRF_K = 60;

const RECENCY = ['day', 'week', 'month', 'year'] as const;
type Recency = (typeof RECENCY)[number];

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Second-level labels that sit under a country code (example.co.uk). */
const COUNTRY_SECOND_LEVEL = new Set([
  'co',
  'com',
  'org',
  'net',
  'gov',
  'ac',
  'edu',
  'or',
  'ne',
  'go',
]);

/**
 * The site a URL belongs to, for the per-site cap: the registrable domain,
 * so blog.mean.ceo and mean.ceo are one site (as Google groups subdomains
 * with their root). A heuristic, not the public suffix list: two labels, or
 * three under a country code's second level (bbc.co.uk).
 */
export function siteOf(url: string): string {
  const host = domainOf(url).toLowerCase();
  if (!host) return '';
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  const take = tld.length === 2 && COUNTRY_SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-take).join('.');
}

/**
 * The key a page is known by this turn: the URL as the search returned it,
 * trimmed, minus a #fragment. Both the de-duplication and the citation
 * numbers use it, so a page the merge treats as one has one number.
 */
export function sourceKey(url: string): string {
  return String(url ?? '')
    .trim()
    .replace(/#.*$/, '');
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
 * next free one. 1-based. Keyed by `sourceKey`, so the same page found twice
 * keeps its number.
 */
export function citationFor(
  registry: Map<string, number>,
  url: string,
): number {
  const key = sourceKey(url);
  const known = registry.get(key);
  if (known !== undefined) return known;
  const next = registry.size + 1;
  registry.set(key, next);
  return next;
}

/** A candidate after fusion. */
export interface FusedResult {
  result: TavilySearchResult;
  site: string;
  /** Reciprocal rank fusion score: higher is better. */
  fused: number;
}

/**
 * Merge ranked lists into one, best first: one entry per page (`sourceKey`),
 * scored by reciprocal rank fusion. Ties go to Tavily's own score, then to
 * the order first seen, so the merge is deterministic.
 */
export function fuseResults(lists: TavilySearchResult[][]): FusedResult[] {
  const byKey = new Map<string, FusedResult & { first: number }>();
  let seen = 0;
  for (const list of lists) {
    list.forEach((result, rank) => {
      const key = sourceKey(result.url);
      if (!key) return;
      const add = 1 / (RRF_K + rank + 1);
      const known = byKey.get(key);
      if (known) {
        known.fused += add;
        if ((result.score ?? 0) > (known.result.score ?? 0)) {
          // Keep the better snippet, under the URL as first returned.
          known.result = { ...result, url: known.result.url };
        }
      } else {
        byKey.set(key, {
          result,
          site: siteOf(result.url),
          fused: add,
          first: seen++,
        });
      }
    });
  }
  return [...byKey.values()]
    .sort(
      (a, b) =>
        b.fused - a.fused ||
        (b.result.score ?? 0) - (a.result.score ?? 0) ||
        a.first - b.first,
    )
    .map(({ result, site, fused }) => ({ result, site, fused }));
}

/**
 * At most `perSite` from any one site, interleaved: every site's best page
 * first (sites ordered by that page's rank), then every site's second, and
 * so on — so the top of the list is as many different sites as there are.
 */
export function diversify(
  ranked: FusedResult[],
  limit: number,
  perSite = PER_DOMAIN_CAP,
): FusedResult[] {
  const sites = new Map<string, FusedResult[]>();
  for (const r of ranked) {
    const bucket = sites.get(r.site) ?? [];
    if (bucket.length < perSite) bucket.push(r);
    sites.set(r.site, bucket);
  }
  const out: FusedResult[] = [];
  for (let round = 0; round < perSite && out.length < limit; round++) {
    for (const bucket of sites.values()) {
      if (out.length >= limit) break;
      if (bucket[round]) out.push(bucket[round]);
    }
  }
  return out;
}

/**
 * The sites that crowded the pool: those with more candidates than the cap
 * lets through. Their hostnames as seen, plus the site itself, for Tavily's
 * `exclude_domains`.
 */
export function crowdingDomains(ranked: FusedResult[]): string[] {
  const count = new Map<string, number>();
  for (const r of ranked) count.set(r.site, (count.get(r.site) ?? 0) + 1);
  const out = new Set<string>();
  for (const r of ranked) {
    if (!r.site || (count.get(r.site) ?? 0) <= PER_DOMAIN_CAP) continue;
    out.add(r.site);
    const host = domainOf(r.result.url).toLowerCase();
    if (host) out.add(host);
  }
  return [...out];
}

/** The model's query first, then its angles: trimmed, distinct, at most MAX_QUERIES. */
export function queriesOf(query: string, extra: unknown): string[] {
  const all = [query, ...(Array.isArray(extra) ? (extra as unknown[]) : [])]
    .map((q) => (typeof q === 'string' ? q.trim() : ''))
    .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of all) {
    const k = q.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(q);
  }
  return out.slice(0, MAX_QUERIES);
}

export function createWebTools(tavily: TavilyService): AgentToolDefinition[] {
  return [
    {
      name: 'web_search',
      description: `Search the live web. USE IT WHENEVER: the user says to search / google / look something up (always, even if you think you know); the answer could have changed since your training cutoff (news, prices, releases, "latest", "current", "today", this year, "did X happen yet"); a platform fact that moves and platform_requirements does not answer (API or policy changes, a new format, news about a network; for caption/media limits call platform_requirements first); a person, product, company, tool or term you cannot confidently place; or the user wants a picture of a real-world subject (type: "images"). DO NOT use it for the user's own workspace data (other tools cover posts, channels, campaigns, inbox, library, schedule), for writing captions or hashtags, or for stable general knowledge. Search before answering, never after. For anything broader than one fact, pass 1-2 extra angles in \`queries\`: they run in parallel and the results are merged across several different sites (at most 2 per site). Returns source results (and optionally web images). Each result carries a \`citation\` number: summarise in your own words and cite a fact with that number in brackets, e.g. [3], right after the claim. Cross-check key facts across different sites and prefer primary or authoritative sources. Numbers continue across searches in one turn; use only numbers a result gave you. The UI shows the sources. IMPORTANT: web images are NOT licensed for publishing; for post images use search_media (Unsplash/Pexels) instead, and tell the user so.`,
      inputSchema: {
        query: z.string().describe('The web search query.'),
        queries: z
          .array(z.string())
          .max(MAX_QUERIES - 1)
          .optional()
          .describe(
            'Up to 2 more queries, run in parallel with `query`: another phrasing, a sub-question, or the official source (e.g. "Instagram official announcement Reels length"). Leave out for a single simple fact.',
          ),
        type: z
          .enum(['info', 'images', 'any'])
          .optional()
          .describe(
            '"info" for answers (default), "images" to show web images, "any" for both.',
          ),
        recency: z
          .enum(RECENCY)
          .optional()
          .describe(
            'Only pages published in the last day / week / month / year. Use for "this week", "today", "latest" questions. Undated pages are dropped.',
          ),
        maxResults: z
          .number()
          .optional()
          .describe(
            `Max text results (1-${MAX_RESULTS}). Default ${DEFAULT_RESULTS}.`,
          ),
      },
      handler: async (args, ctx) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        const type = (['info', 'images', 'any'] as const).includes(
          args.type as 'info' | 'images' | 'any',
        )
          ? (args.type as 'info' | 'images' | 'any')
          : 'info';
        const maxResults = Math.min(
          Math.max(Number(args.maxResults) || DEFAULT_RESULTS, 1),
          MAX_RESULTS,
        );
        const timeRange = (RECENCY as readonly string[]).includes(
          args.recency as string,
        )
          ? (args.recency as Recency)
          : undefined;
        const includeImages = type === 'images' || type === 'any';
        const queries = queriesOf(query, args.queries);
        if (queries.length === 0) queries.push(query);

        const settled = await Promise.allSettled(
          queries.map((q, i) =>
            tavily.search(q, {
              maxResults: CANDIDATES_PER_QUERY,
              // The images come from the model's own query only.
              includeImages: includeImages && i === 0,
              searchDepth: 'basic',
              ...(timeRange ? { timeRange } : {}),
            }),
          ),
        );
        const responses = settled.flatMap((s): TavilySearchResponse[] =>
          s.status === 'fulfilled' ? [s.value] : [],
        );
        // Every query failed: fail the call, as a single search did.
        if (responses.length === 0) {
          throw (settled[0] as PromiseRejectedResult).reason;
        }

        const lists = responses.map((r) => r.results ?? []);
        let ranked = fuseResults(lists);
        let picked = diversify(ranked, maxResults);

        // One or two sites crowded the pool and the cap left the list short:
        // one more search, without them.
        const crowding = crowdingDomains(ranked);
        if (picked.length < maxResults && crowding.length > 0) {
          try {
            const extra = await tavily.search(queries[0], {
              maxResults: CANDIDATES_PER_QUERY,
              includeImages: false,
              searchDepth: 'basic',
              excludeDomains: crowding,
              ...(timeRange ? { timeRange } : {}),
            });
            ranked = fuseResults([...lists, extra.results ?? []]);
            picked = diversify(ranked, maxResults);
          } catch {
            // The capped list is still a good answer.
          }
        }

        const citations = citationRegistry(ctx);
        const results = picked.map(({ result: r }) => ({
          title: r.title,
          url: r.url,
          content: (r.content || '').slice(0, 300),
          citation: citationFor(citations, r.url),
        }));

        const imagePool =
          includeImages && settled[0].status === 'fulfilled'
            ? (settled[0].value.images ?? [])
            : [];
        const images = imagePool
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
          }));

        return { kind: 'web' as const, query, results, images };
      },
    },
  ];
}
