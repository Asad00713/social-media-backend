import express from 'express';
import type { JsonBounds } from './body-shape.middleware';

/**
 * Routes whose bodies legitimately outgrow the global ceilings (main.ts:
 * 256kb, depth 12, 5,000 nodes). Kept out of main.ts so a spec can build the
 * exact parser and bounds without booting the app.
 *
 * `POST /webhooks/whatsapp` carries the WhatsApp Business app history import.
 * One meta-spec history chunk of ~1,000 messages is past 256kb, ~1,700 is past
 * 5,000 nodes, and a text message already sits at depth 12, so an unsupported
 * message with `errors[].error_data` (depth 14) refused the whole chunk with a
 * 413. Meta retries get the same 413, and history is sent once only, so the
 * import was lost for good.
 */
export const WHATSAPP_WEBHOOK_ROUTE = '/webhooks/whatsapp';
export const WHATSAPP_WEBHOOK_BODY_LIMIT = '20mb';

/** Still bounded: deep enough for any Meta message shape, not unbounded. */
export const WHATSAPP_WEBHOOK_JSON_BOUNDS: JsonBounds = {
  maxDepth: 32,
  maxNodes: 1_000_000,
};

/** Per-route shape bounds for `bodyShapeMiddleware`; every other route keeps the defaults. */
export const ROUTE_JSON_BOUNDS: Readonly<Record<string, JsonBounds>> = {
  [WHATSAPP_WEBHOOK_ROUTE]: WHATSAPP_WEBHOOK_JSON_BOUNDS,
};

/**
 * A JSON parser for one route that keeps the exact bytes on `req.rawBody`,
 * the same way Nest's own parser does with `rawBody: true`. The WhatsApp
 * webhook verifies `X-Hub-Signature-256` over those bytes, so they must be
 * the ones Meta signed, untouched by parsing.
 */
export function rawBodyJsonParser(limit: string) {
  return express.json({
    limit,
    verify: (req: express.Request & { rawBody?: Buffer }, _res, buf) => {
      req.rawBody = buf;
    },
  });
}
