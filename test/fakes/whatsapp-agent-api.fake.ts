import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'http';
import { createHash, randomUUID } from 'crypto';
import type { AddressInfo } from 'net';

/**
 * An in-process stand-in for the WhatsApp Agent Platform API
 * (https://api.whatsapp.com/agent/v1), so no spec ever calls the real one.
 *
 * Models what the bridge depends on, from the Developer Manual v1:
 * - Bearer auth: absent/malformed header -> 401 code 190; unknown key -> 400
 *   code 100 (§Authentication).
 * - GET /updates long poll: entries numbered from `firstOffset` (set it past
 *   2^53 to prove offsets are never rounded); `offset` omitted = head;
 *   200 with `next_offset` written as a bare JSON integer; 204 with no body
 *   on timeout; a NEWER poll for the same agent ends the held one with 409
 *   code 1752041 (§2, §5).
 * - POST /messages: only the creator may be messaged (403 code 131005);
 *   text over 4096 -> 400 code 100.
 * - POST /statuses: recorded.
 * - Media (§4): `addMedia()` stores an inbound file; GET /media/<id> returns
 *   its metadata with a `url` on this server (GET <url> needs the bearer too);
 *   POST /media (multipart) records the upload and returns an id; a media
 *   message (`type` image/video/...) is recorded in `mediaSent`.
 * - `failNext()` scripts any status/code for the next N calls of a route.
 */

export interface FakeMessage {
  from?: string;
  id: string;
  timestamp?: string;
  type?: string;
  text?: { body: string };
  [k: string]: unknown;
}

interface FakeAgent {
  agentId: string;
  creator: string;
  profileName?: string;
  firstOffset: bigint;
  entries: FakeMessage[];
  sent: Array<{ to: string; body: string; previewUrl: boolean }>;
  mediaSent: Array<{
    to: string;
    type: string;
    media: Record<string, unknown>;
  }>;
  statuses: Array<{ messageId: string; typing: boolean }>;
  held: Array<{ end: (status: number, body?: string) => void }>;
  waiters: Array<() => void>;
}

type Route = 'updates' | 'messages' | 'statuses' | 'media' | 'media-content';

export interface FakeStoredMedia {
  bytes: Buffer;
  mime: string;
  filename?: string;
}

export interface FakeRequest {
  route: Route | 'other';
  method: string;
  query: URLSearchParams;
  key: string | null;
  at: number;
}

export class FakeAgentApi {
  readonly agents = new Map<string, FakeAgent>();
  readonly requests: FakeRequest[] = [];
  /** Held polls ended by a newer poll for the same agent (409s served). */
  replaced = 0;
  private readonly scripted: Record<
    Route,
    Array<{ status: number; code?: number; details?: string }>
  > = {
    updates: [],
    messages: [],
    statuses: [],
    media: [],
    'media-content': [],
  };
  /** Inbound files, by media id (any agent's key may read them). */
  readonly media = new Map<string, FakeStoredMedia>();
  /** Files the bridge uploaded with POST /media, in order. */
  readonly uploads: Array<FakeStoredMedia & { id: string; key: string }> = [];
  private server!: Server;
  baseUrl = '';
  /** Upper bound on a held poll, so specs never wait the real 25 s. */
  maxHoldMs = 300;

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/agent/v1`;
    return this;
  }

  async stop(): Promise<void> {
    for (const a of this.agents.values()) {
      for (const h of a.held.splice(0)) h.end(204);
    }
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  addAgent(
    key: string,
    opts: {
      agentId?: string;
      creator?: string;
      profileName?: string;
      firstOffset?: bigint;
    } = {},
  ): FakeAgent {
    const agent: FakeAgent = {
      agentId: opts.agentId ?? '123456789',
      creator: opts.creator ?? 'user:50972923564215',
      profileName: opts.profileName,
      firstOffset: opts.firstOffset ?? 1000n,
      entries: [],
      sent: [],
      mediaSent: [],
      statuses: [],
      held: [],
      waiters: [],
    };
    this.agents.set(key, agent);
    return agent;
  }

  /** Rotate/revoke: the old key stops working (400 code 100). */
  revoke(key: string): void {
    this.agents.delete(key);
  }

  /** The creator writes to the agent. */
  push(key: string, msg: Partial<FakeMessage> & { id: string }): void {
    const a = this.mustAgent(key);
    a.entries.push({
      from: a.creator,
      timestamp: String(Math.floor(Date.now() / 1000)),
      type: 'text',
      ...msg,
    });
    for (const w of a.waiters.splice(0)) w();
  }

  /**
   * Store an inbound file. Returns the digests WhatsApp would send: Base64
   * on the message (§2), hex from GET /media (§4).
   */
  addMedia(
    id: string,
    bytes: Buffer,
    mime: string,
  ): { sha256Base64: string; sha256Hex: string } {
    this.media.set(id, { bytes, mime });
    const d = createHash('sha256').update(bytes).digest();
    return { sha256Base64: d.toString('base64'), sha256Hex: d.toString('hex') };
  }

  failNext(
    route: Route,
    err: { status: number; code?: number; details?: string },
    times = 1,
  ): void {
    for (let i = 0; i < times; i++) this.scripted[route].push(err);
  }

  sentTo(key: string) {
    return this.mustAgent(key).sent;
  }

  polls(key?: string): FakeRequest[] {
    return this.requests.filter(
      (r) => r.route === 'updates' && (key === undefined || r.key === key),
    );
  }

  private mustAgent(key: string): FakeAgent {
    const a = this.agents.get(key);
    if (!a) throw new Error(`fake: no agent for key`);
    return a;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://fake');
    const path = url.pathname.replace(/^\/agent\/v1/, '');
    const route: Route | 'other' =
      path === '/updates'
        ? 'updates'
        : path === '/messages'
          ? 'messages'
          : path === '/statuses'
            ? 'statuses'
            : /^\/media\/[^/]+\/content$/.test(path)
              ? 'media-content'
              : /^\/media(\/[^/]+)?$/.test(path)
                ? 'media'
                : 'other';
    const auth = req.headers.authorization ?? '';
    const m = /^Bearer (\S+)$/.exec(auth);
    const key = m ? m[1] : null;
    this.requests.push({
      route,
      method: req.method ?? '',
      query: url.searchParams,
      key,
      at: Date.now(),
    });
    const raw = await readBody(req);
    const body = raw.toString('utf8');

    if (route === 'other') return send(res, 404, err(100, 'not found'));
    if (!key) return send(res, 401, err(190, 'missing header'));
    const scripted = this.scripted[route].shift();
    if (scripted) {
      return send(
        res,
        scripted.status,
        scripted.status === 204
          ? undefined
          : err(scripted.code ?? 2, scripted.details),
      );
    }
    const agent = this.agents.get(key);
    if (!agent) return send(res, 400, err(100, 'Invalid OAuth access token'));

    if (route === 'updates') return this.updates(agent, url, res);
    if (route === 'media' || route === 'media-content') {
      return this.mediaRoute(route, path, req, raw, key, res);
    }
    const json = (body ? JSON.parse(body) : {}) as Record<string, unknown>;
    if (route === 'messages') {
      const to = typeof json.to === 'string' ? json.to : '';
      if (to !== agent.creator)
        return send(res, 403, err(131005, 'not creator'));
      const type = typeof json.type === 'string' ? json.type : 'text';
      if (type !== 'text') {
        const media = (json[type] ?? {}) as Record<string, unknown>;
        const known = this.uploads.some((u) => u.id === media.id);
        if (!known) return send(res, 400, err(131009, 'unknown media id'));
        if (typeof media.caption === 'string' && media.caption.length > 1024)
          return send(res, 400, err(100, `${type}.caption`));
        agent.mediaSent.push({ to, type, media });
        return send(
          res,
          200,
          JSON.stringify({
            messaging_product: 'whatsapp',
            contacts: [{ input: to, wa_id: to }],
            messages: [{ id: `wamid.media.${agent.mediaSent.length}` }],
          }),
        );
      }
      const text = (json.text ?? {}) as {
        body?: string;
        preview_url?: boolean;
      };
      if ((text.body ?? '').length > 4096)
        return send(res, 400, err(100, 'text.body'));
      agent.sent.push({
        to,
        body: text.body ?? '',
        previewUrl: text.preview_url === true,
      });
      return send(
        res,
        200,
        JSON.stringify({
          messaging_product: 'whatsapp',
          contacts: [{ input: to, wa_id: to }],
          messages: [{ id: `wamid.out.${agent.sent.length}` }],
        }),
      );
    }
    const typing =
      (json.typing_indicator as { type?: string } | undefined)?.type === 'text';
    agent.statuses.push({
      messageId: typeof json.message_id === 'string' ? json.message_id : '',
      typing,
    });
    return send(res, 200, JSON.stringify({ success: true }));
  }

  private async mediaRoute(
    route: 'media' | 'media-content',
    path: string,
    req: IncomingMessage,
    raw: Buffer,
    key: string,
    res: ServerResponse,
  ) {
    const id = decodeURIComponent(path.split('/')[2] ?? '');
    if (route === 'media-content') {
      const m = this.media.get(id);
      if (!m) return send(res, 404, err(100, 'unknown media'));
      res.writeHead(200, {
        'Content-Type': m.mime,
        'Content-Length': String(m.bytes.length),
      });
      res.end(m.bytes);
      return;
    }
    if (req.method === 'GET') {
      const m = this.media.get(id);
      if (!m) return send(res, 400, err(100, 'unknown media id'));
      return send(
        res,
        200,
        JSON.stringify({
          url: `${this.baseUrl}/media/${encodeURIComponent(id)}/content`,
          mime_type: m.mime,
          sha256: createHash('sha256').update(m.bytes).digest('hex'),
          file_size: m.bytes.length,
          id,
          messaging_product: 'whatsapp',
        }),
      );
    }
    // POST /media, multipart: parse it the way any server would.
    const form = await new Response(new Uint8Array(raw), {
      headers: { 'content-type': req.headers['content-type'] ?? '' },
    })
      .formData()
      .catch(() => null);
    const file = form?.get('file');
    if (
      !form ||
      form.get('messaging_product') !== 'whatsapp' ||
      !(file instanceof Blob)
    ) {
      return send(res, 400, err(131009, 'messaging_product or file missing'));
    }
    const typeField = form.get('type');
    const upload = {
      id: randomUUID(),
      key,
      bytes: Buffer.from(await file.arrayBuffer()),
      mime: typeof typeField === 'string' ? typeField : file.type,
      filename: (file as Blob & { name?: string }).name,
    };
    this.uploads.push(upload);
    return send(res, 200, JSON.stringify({ id: upload.id }));
  }

  private updates(agent: FakeAgent, url: URL, res: ServerResponse) {
    // A newer poll replaces the held one (§5: 409 code 1752041).
    for (const h of agent.held.splice(0)) {
      this.replaced += 1;
      h.end(409, err(1752041, 'A newer poll for this agent replaced this one'));
    }
    const head = agent.firstOffset + BigInt(agent.entries.length);
    const rawOffset = url.searchParams.get('offset');
    let offset = rawOffset === null ? head : BigInt(rawOffset);
    if (offset < 0n) offset = 0n;
    const limit = Math.min(
      100,
      Number(url.searchParams.get('limit') ?? 50) || 50,
    );
    const timeoutSec = Math.max(
      0,
      Math.min(25, Number(url.searchParams.get('timeout') ?? 15)),
    );

    const tryAnswer = (): boolean => {
      const start =
        offset < agent.firstOffset ? 0 : Number(offset - agent.firstOffset);
      const slice = agent.entries.slice(start, start + limit);
      if (slice.length === 0) return false;
      const next = agent.firstOffset + BigInt(start + slice.length);
      const payload = JSON.stringify({
        object: 'whatsapp_agent_platform',
        entry: [
          {
            id: agent.agentId,
            changes: [
              {
                field: 'messages',
                value: {
                  messaging_product: 'whatsapp',
                  contacts: [
                    {
                      wa_id: agent.creator,
                      ...(agent.profileName
                        ? { profile: { name: agent.profileName } }
                        : {}),
                    },
                  ],
                  messages: slice,
                  statuses: [],
                },
              },
            ],
          },
        ],
        next_offset: '__NEXT__',
      }).replace('"__NEXT__"', next.toString());
      send(res, 200, payload);
      return true;
    };
    if (tryAnswer()) return;

    let done = false;
    const finish = (status: number, body?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      agent.held = agent.held.filter((h) => h !== holder);
      send(res, status, body);
    };
    const holder = { end: finish };
    const timer = setTimeout(
      () => finish(204),
      Math.min(timeoutSec * 1000, this.maxHoldMs),
    );
    agent.held.push(holder);
    agent.waiters.push(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      agent.held = agent.held.filter((h) => h !== holder);
      if (!tryAnswer()) send(res, 204);
    });
    res.on('close', () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        agent.held = agent.held.filter((h) => h !== holder);
      }
    });
  }
}

function err(code: number, details?: string): string {
  return JSON.stringify({
    error: {
      message: `(#${code}) fake`,
      type: 'OAuthException',
      code,
      ...(details
        ? { error_data: { messaging_product: 'whatsapp', details } }
        : {}),
      fbtrace_id: 'FAKE-TRACE',
    },
  });
}

function send(res: ServerResponse, status: number, body?: string) {
  if (res.headersSent || res.destroyed) return;
  if (status === 204 || body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.concat(chunks)));
  });
}
