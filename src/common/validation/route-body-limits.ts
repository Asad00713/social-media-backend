import express from 'express';
import { verifyMetaSignature } from '../utils/webhook-signature.util';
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

/**
 * `POST /inbox/workspaces/:workspaceId/contacts/imports/:importId/rows` takes
 * up to 500 rows a batch. At the DTO caps (name 255, phone 32, email 320,
 * 20 tags of 40) a worst-case row is about 1.5kB, so a full batch is about
 * 770kB: past the global 256kb, under 1mb. Shape bounds need no widening: only
 * objects and arrays count as nodes, so 500 rows is about 1,002 nodes against
 * the 5,000 limit, at depth 3.
 *
 * The parser is registered before the global JSON parser in main.ts (the
 * first parser to read a body wins), and matches this one route only.
 */
export const CONTACT_IMPORT_ROWS_ROUTE =
  /^\/inbox\/workspaces\/[^/]+\/contacts\/imports\/[^/]+\/rows\/?$/;
export const CONTACT_IMPORT_BODY_LIMIT = '1mb';

export function contactImportRowsBodyParser(): express.RequestHandler {
  return express.json({ limit: CONTACT_IMPORT_BODY_LIMIT });
}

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
 * The body parser for `POST /webhooks/whatsapp`: the Meta signature is checked
 * over the raw bytes BEFORE anything parses them.
 *
 * The route's ceilings are large (20mb, 1,000,000 nodes), so parsing first
 * would let anyone, unauthenticated, make us parse and walk a 20mb body. Here
 * a delivery that is not signed with `META_APP_SECRET` (the secret the
 * controller checks with) is refused with a 401 and is never parsed:
 *
 *   1. `express.raw` buffers the bytes, still capped at 20mb.
 *   2. No secret, no `X-Hub-Signature-256` or a signature that does not match
 *      the bytes: 401 `invalid signature`, `JSON.parse` never runs.
 *   3. Signed but not JSON: 400.
 *   4. Otherwise `req.rawBody` is the exact signed bytes and `req.body` the
 *      parsed object, as Nest's own parser leaves them, so `bodyShapeMiddleware`
 *      (depth 32, 1M nodes here) and the controller's own signature check
 *      still run after it.
 *
 * Both steps act on POST only. A GET (the `hub.challenge` handshake) carries
 * no body and passes straight through; any other method falls to the global
 * 256kb parser like every other route.
 *
 * The secret is read per request, not at module load, so a deployment (or a
 * spec) that sets it later is honoured.
 */
export function whatsappWebhookBodyParser(): express.RequestHandler[] {
  const raw = express.raw({
    type: () => true,
    limit: WHATSAPP_WEBHOOK_BODY_LIMIT,
  });

  const postOnlyRaw: express.RequestHandler = (req, res, next) => {
    if (req.method !== 'POST') return next();
    raw(req, res, next);
  };

  const verifyThenParse: express.RequestHandler = (req, res, next) => {
    if (req.method !== 'POST') return next();

    const body: unknown = req.body;
    const buf = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    const appSecret = process.env.META_APP_SECRET || '';
    const signed =
      !!appSecret &&
      verifyMetaSignature({
        appSecret,
        signatureHeader: req.headers['x-hub-signature-256'] as
          | string
          | undefined,
        rawBody: buf,
      });
    if (!signed) {
      res.status(401).send('invalid signature');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch {
      res.status(400).send('invalid JSON');
      return;
    }
    (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    req.body = parsed;
    next();
  };

  return [postOnlyRaw, verifyThenParse];
}
