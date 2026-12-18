import express from 'express';
import request from 'supertest';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpException } from '@nestjs/common';
import { verifyMetaSignature } from '../utils/webhook-signature.util';
import { bodyShapeMiddleware } from './body-shape.middleware';
import {
  rawBodyJsonParser,
  ROUTE_JSON_BOUNDS,
  WHATSAPP_WEBHOOK_BODY_LIMIT,
  WHATSAPP_WEBHOOK_ROUTE,
} from './route-body-limits';

// Only a local in-process server is reached. Both fetches are stubbed so a
// stray outbound call fails loudly, and the last case proves neither ran.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec')) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

const SECRET = 'app-secret';
const sign = (raw: string) =>
  'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex');

/**
 * The parser chain main.ts builds, in its order: the route parser first, then
 * a global 256kb JSON parser that keeps rawBody (what Nest's `useBodyParser`
 * with `rawBody: true` installs), then the shape guard with the route bounds.
 * The WhatsApp handler verifies the signature exactly as the controller does.
 */
function buildApp() {
  const app = express();
  app.use(
    WHATSAPP_WEBHOOK_ROUTE,
    rawBodyJsonParser(WHATSAPP_WEBHOOK_BODY_LIMIT),
  );
  app.use(rawBodyJsonParser('256kb'));
  app.use(bodyShapeMiddleware(ROUTE_JSON_BOUNDS));
  app.post(WHATSAPP_WEBHOOK_ROUTE, (req, res) => {
    const raw = (req as express.Request & { rawBody?: Buffer }).rawBody;
    const ok =
      !!raw &&
      verifyMetaSignature({
        appSecret: SECRET,
        signatureHeader: req.headers['x-hub-signature-256'] as string,
        rawBody: raw,
      });
    if (!ok) return res.status(401).send('invalid signature');
    const body = req.body as { entry: unknown[] };
    res.status(200).json({ entries: body.entry.length });
  });
  app.post('/posts', (_req, res) => {
    res.status(200).send('ok');
  });
  // The guard throws Nest's PayloadTooLargeException; Nest's filter answers
  // with its status, and so does this stand-in.
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- four parameters make it an error handler
      _next: express.NextFunction,
    ) => {
      const status =
        err instanceof HttpException
          ? err.getStatus()
          : ((err as { status?: number }).status ?? 500);
      res.status(status).send(String((err as Error).message));
    },
  );
  return app;
}

/**
 * A history delivery (meta-spec section 4 shape) of `count` messages. Every
 * tenth is an unsupported message with `errors[].error_data`, which sits at
 * depth 14 - two past the global ceiling.
 */
function historyDelivery(count: number) {
  const messages = Array.from({ length: count }, (_, i) =>
    i % 10 === 0
      ? {
          from: '15551234567',
          id: `wamid.H${i}`,
          timestamp: '1719300000',
          type: 'unsupported',
          errors: [
            {
              code: 131051,
              title: 'Message type unknown',
              error_data: {
                details: 'Message type is currently not supported',
              },
            },
          ],
        }
      : {
          from: '15551234567',
          id: `wamid.H${i}`,
          timestamp: '1719300000',
          type: 'text',
          text: { body: `message ${i} `.padEnd(300, 'x') },
        },
  );
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-1',
        changes: [
          {
            field: 'history',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '15550001111',
                phone_number_id: '106',
              },
              history: [
                {
                  metadata: { phase: 0, chunk_order: 1, progress: 10 },
                  threads: [{ id: '15551234567', messages }],
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

const deepText = (n: number) => '{"n":'.repeat(n) + '{}' + '}'.repeat(n);

describe('POST /webhooks/whatsapp has its own body ceilings', () => {
  it('accepts a signed history chunk over 1 MB with a message at depth 14, signature intact', async () => {
    const raw = JSON.stringify(historyDelivery(4_000));
    expect(Buffer.byteLength(raw)).toBeGreaterThan(1024 * 1024);

    const res = await request(buildApp())
      .post(WHATSAPP_WEBHOOK_ROUTE)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(raw))
      .send(raw);

    // 200 proves the parser kept the exact signed bytes AND both ceilings let
    // it through: 4,000 messages is well past 5,000 nodes too.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ entries: 1 });
  });

  it('a mis-signed history chunk is still refused', async () => {
    const raw = JSON.stringify(historyDelivery(10));
    const res = await request(buildApp())
      .post(WHATSAPP_WEBHOOK_ROUTE)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(raw + ' '))
      .send(raw);
    expect(res.status).toBe(401);
  });

  it('the webhook is still bounded past 20 MB and past depth 32', async () => {
    const huge = JSON.stringify({ pad: 'x'.repeat(21 * 1024 * 1024) });
    const tooBig = await request(buildApp())
      .post(WHATSAPP_WEBHOOK_ROUTE)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(huge))
      .send(huge);
    expect(tooBig.status).toBe(413);

    const deep = deepText(40);
    const tooDeep = await request(buildApp())
      .post(WHATSAPP_WEBHOOK_ROUTE)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(deep))
      .send(deep);
    expect(tooDeep.status).toBe(413);
    expect(tooDeep.text).toMatch(/max 32/);
  });

  it('every other route keeps 256kb and the old shape bounds', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(300 * 1024) });
    const overSize = await request(buildApp())
      .post('/posts')
      .set('Content-Type', 'application/json')
      .send(big);
    expect(overSize.status).toBe(413);

    const deep = await request(buildApp())
      .post('/posts')
      .set('Content-Type', 'application/json')
      .send(deepText(13));
    expect(deep.status).toBe(413);
    expect(deep.text).toMatch(/max 12/);

    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 6_000; i++) wide[`k${i}`] = {};
    const tooMany = await request(buildApp())
      .post('/posts')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(wide));
    expect(tooMany.status).toBe(413);
    expect(tooMany.text).toMatch(/max 5000/);

    const fine = await request(buildApp())
      .post('/posts')
      .set('Content-Type', 'application/json')
      .send({ content: 'hi', metadata: { a: { b: 1 } } });
    expect(fine.status).toBe(200);
  });

  it('main.ts registers the route parser before the global parsers', () => {
    const main = readFileSync(join(__dirname, '../../main.ts'), 'utf8');
    const route = main.indexOf(
      'rawBodyJsonParser(WHATSAPP_WEBHOOK_BODY_LIMIT)',
    );
    const globalParser = main.indexOf("useBodyParser('json'");
    expect(route).toBeGreaterThan(-1);
    expect(route).toBeLessThan(globalParser);
  });

  it('never reaches the network', () => {
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
