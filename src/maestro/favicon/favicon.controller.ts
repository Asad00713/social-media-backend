import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { ClientIpThrottlerGuard } from '../../common/guards/client-ip-throttler.guard';
import { FaviconService } from './favicon.service';

/** A browser caches a logo for a week; logos change rarely. */
const CACHE_CONTROL = 'public, max-age=604800, stale-while-revalidate=86400';

/**
 * `GET /maestro/favicon?domain=example.com` — a cited site's logo.
 *
 * Public on purpose: it is loaded by an `<img>`, which cannot carry the
 * in-memory access token, and it serves nothing private (any site's public
 * icon). Throttled per client IP so it cannot be used as a free proxy.
 * 404 when there is no icon; the client then draws the site's letter.
 */
@Controller('maestro/favicon')
export class FaviconController {
  constructor(private readonly favicons: FaviconService) {}

  @Get()
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  async get(
    @Query('domain') domain: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const icon = await this.favicons.get(domain);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Defence in depth: even opened directly, the response can run nothing.
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    if (!icon) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', icon.contentType);
    res.setHeader('Cache-Control', CACHE_CONTROL);
    res.status(200).end(icon.body);
  }
}
