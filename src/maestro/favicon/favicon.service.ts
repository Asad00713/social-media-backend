import { Injectable, Logger } from '@nestjs/common';

/**
 * Site logos for the sources Maestro cites, fetched on the SERVER.
 *
 * The browser could ask Google's favicon service directly, but then Google
 * learns which pages each user was shown. Proxied here, the user's browser
 * only ever talks to us; Google sees our server and a domain name.
 *
 * Only Google's fixed favicon host is ever contacted (the domain is a query
 * parameter, never a URL we fetch), so this is not an SSRF surface.
 */

export interface Favicon {
  body: Buffer;
  contentType: string;
}

/** A hostname: labels of letters, digits and hyphens, at least one dot. */
const HOSTNAME =
  /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

const FAVICON_ENDPOINT = 'https://www.google.com/s2/favicons';
/**
 * Raster types only. An SVG is a document that can run script: served from
 * our API origin and opened directly, it would execute there.
 */
const RASTER_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);
const ICON_SIZE = 64;
const MAX_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 3_000;
const MAX_ENTRIES = 1_000;
const HIT_TTL_MS = 24 * 60 * 60 * 1000;
/** A domain with no icon is asked again after an hour, not on every render. */
const MISS_TTL_MS = 60 * 60 * 1000;

interface Entry {
  icon: Favicon | null;
  expires: number;
}

/** The domain a request names, normalised, or null when it is not a hostname. */
export function normaliseDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const domain = raw
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  return HOSTNAME.test(domain) ? domain : null;
}

@Injectable()
export class FaviconService {
  private readonly logger = new Logger(FaviconService.name);
  /** Insertion-ordered, so the oldest entry is the first key (a small LRU). */
  private readonly cache = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<Favicon | null>>();

  /** The HTTP client; a field rather than a constructor param so Nest DI leaves it alone (specs swap it). */
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => fetch(url, init);

  /** The site's icon, or null when the domain is invalid or has none. */
  async get(rawDomain: unknown): Promise<Favicon | null> {
    const domain = normaliseDomain(rawDomain);
    if (!domain) return null;

    const cached = this.cache.get(domain);
    if (cached && cached.expires > Date.now()) {
      // Refresh its place: recently used entries are evicted last.
      this.cache.delete(domain);
      this.cache.set(domain, cached);
      return cached.icon;
    }

    const pending = this.inFlight.get(domain);
    if (pending) return pending;

    const request = this.fetchIcon(domain).finally(() =>
      this.inFlight.delete(domain),
    );
    this.inFlight.set(domain, request);
    return request;
  }

  private async fetchIcon(domain: string): Promise<Favicon | null> {
    let icon: Favicon | null = null;
    try {
      const url = `${FAVICON_ENDPOINT}?domain=${encodeURIComponent(domain)}&sz=${ICON_SIZE}`;
      const res = await this.fetchImpl(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: 'follow',
      });
      const contentType = (res.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      const declared = Number(res.headers.get('content-length') ?? '0');
      if (res.ok && RASTER_TYPES.has(contentType) && declared <= MAX_BYTES) {
        const body = Buffer.from(await res.arrayBuffer());
        if (body.length > 0 && body.length <= MAX_BYTES) {
          icon = { body, contentType };
        }
      }
    } catch (error) {
      this.logger.debug(
        `favicon for ${domain} unavailable: ${(error as Error).message}`,
      );
    }
    this.remember(domain, icon);
    return icon;
  }

  private remember(domain: string, icon: Favicon | null): void {
    this.cache.delete(domain);
    this.cache.set(domain, {
      icon,
      expires: Date.now() + (icon ? HIT_TTL_MS : MISS_TTL_MS),
    });
    while (this.cache.size > MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value as string;
      this.cache.delete(oldest);
    }
  }
}
