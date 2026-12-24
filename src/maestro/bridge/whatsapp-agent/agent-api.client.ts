/**
 * Typed client for the WhatsApp Agent Platform API ("Third-Party Agents"),
 * Developer Manual v1 (25 Aug 2026). The whole beta surface is isolated here:
 * if WhatsApp changes an endpoint, a code or a limit, this is the one file.
 *
 * Endpoints used: GET /updates (long poll), POST /messages (text and media),
 * POST /statuses (read receipt + typing), GET /media/<id> (metadata) + its
 * `url` (the bytes, same bearer) and POST /media (multipart upload, §4).
 * Rate limiting is the caller's (`AgentSendLimiter`): this client only talks.
 *
 * The API key is a bearer secret. It is only ever placed in the
 * `Authorization` header and is never part of an error message, a log line or
 * a thrown value -- `AgentApiError` carries the status, the numeric code,
 * WhatsApp's `details` and `fbtrace_id`, nothing else.
 */

import { createHash } from 'crypto';

export const DEFAULT_AGENT_API_BASE = 'https://api.whatsapp.com/agent/v1';

/** Error codes the manual documents (§5 Error reference). Switch on these, never on text. */
export const AGENT_ERROR = {
  INTERNAL: 2,
  /** 400: key present but not valid (also: unknown media id, a length cap). */
  INVALID_PARAMETER: 100,
  /** 401: Authorization header absent or malformed. */
  AUTH_HEADER: 190,
  TOO_MANY_REQUESTS: 130429,
  /** 403: recipient is not the agent's creator. */
  NOT_CREATOR: 131005,
  MALFORMED: 131009,
  /** 503: not accepted for delivery -- not sent, safe to resend. */
  NOT_ACCEPTED: 131016,
  MEDIA_REJECTED: 131053,
  /** 409: a newer poll for this agent replaced this one. */
  POLL_REPLACED: 1752041,
} as const;

/** Inbound message object (§2 Message object). Only what v1 reads is typed. */
export interface AgentInboundMessage {
  from: string;
  id: string;
  /** Unix seconds, as a string. */
  timestamp: string;
  type: string;
  text?: { body?: string };
  [key: string]: unknown;
}

export interface AgentContact {
  wa_id: string;
  profile?: { name?: string };
}

export type AgentUpdatesResult =
  | {
      status: 200;
      /** `entry[0].id` -- the agent's numeric id. */
      agentId: string | null;
      contacts: AgentContact[];
      messages: AgentInboundMessage[];
      /**
       * `next_offset` exactly as WhatsApp wrote it, as a decimal string: the
       * manual says store it as signed 64-bit, and JSON.parse would round
       * anything past 2^53.
       */
      nextOffset: string;
    }
  | { status: 204 };

export type AgentApiErrorKind = 'api' | 'network' | 'timeout' | 'aborted';

export class AgentApiError extends Error {
  constructor(
    readonly kind: AgentApiErrorKind,
    /** HTTP status, 0 when no response arrived. */
    readonly http: number,
    /** `error.code`, null when the body carried none. */
    readonly code: number | null,
    readonly details?: string,
    readonly fbtraceId?: string,
  ) {
    super(
      kind === 'api'
        ? `WhatsApp agent API ${http}${code !== null ? ` code ${code}` : ''}${
            details ? `: ${details}` : ''
          }`
        : `WhatsApp agent API ${kind}`,
    );
    this.name = 'AgentApiError';
  }

  /** WhatsApp refused the key itself: 400/100 (invalid) or 401/190 (header). */
  isKeyRejected(): boolean {
    return (
      (this.http === 400 && this.code === AGENT_ERROR.INVALID_PARAMETER) ||
      (this.http === 401 && this.code === AGENT_ERROR.AUTH_HEADER)
    );
  }

  isPollReplaced(): boolean {
    return this.http === 409;
  }

  isRateLimited(): boolean {
    return this.http === 429;
  }

  /** 503/131016: the send was NOT accepted, so resending cannot duplicate. */
  isNotAccepted(): boolean {
    return this.http === 503;
  }
}

/** next_offset must be a plain signed 64-bit integer. */
const INT64_RE = /^-?\d{1,19}$/;
const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

export function isInt64String(v: string): boolean {
  if (!INT64_RE.test(v)) return false;
  const n = BigInt(v);
  return n >= INT64_MIN && n <= INT64_MAX;
}

/**
 * The top-level `next_offset` read from the raw body, before JSON.parse can
 * round it. Inside a JSON string every quote is escaped, so an unescaped
 * `"next_offset":` can only be the key itself.
 */
export function readNextOffset(raw: string): string | null {
  const m = /"next_offset"\s*:\s*(-?\d+)/.exec(raw);
  return m && isInt64String(m[1]) ? m[1] : null;
}

/** The five media types a message can carry, both ways (§1, §2). */
export type AgentMediaType =
  | 'image'
  | 'audio'
  | 'video'
  | 'document'
  | 'sticker';

export const AGENT_MEDIA_TYPES: readonly AgentMediaType[] = [
  'image',
  'audio',
  'video',
  'document',
  'sticker',
];

const MB = 1024 * 1024;

/** WhatsApp's per-type size limits (§Quick reference, §4). */
export const AGENT_MEDIA_MAX_BYTES: Record<AgentMediaType, number> = {
  image: 5 * MB,
  sticker: 500 * 1024,
  audio: 16 * MB,
  video: 16 * MB,
  document: 16 * MB,
};

/** Caption cap on image / video / document (§1). */
export const AGENT_CAPTION_MAX = 1024;

/** GET /media/<id> (§4). */
export interface AgentMediaMeta {
  id: string;
  url: string;
  mimeType: string | null;
  /** Hex digest of the stored bytes. */
  sha256Hex: string | null;
  fileSize: number | null;
}

export type AgentMediaErrorReason =
  /** The bytes are over the cap for their type. */
  | 'too_large'
  /** The bytes do not hash to the digest WhatsApp sent. */
  | 'sha_mismatch'
  /** The media url is not a WhatsApp/Meta host: the key is never sent there. */
  | 'host_refused';

/** A download that arrived but must not be used. Carries no url or key. */
export class AgentMediaError extends Error {
  constructor(readonly reason: AgentMediaErrorReason) {
    super(`WhatsApp agent media ${reason}`);
    this.name = 'AgentMediaError';
  }
}

/**
 * Hosts the bearer key may be sent to for a media download: the manual's
 * example url is `lookaside.fbsbx.com`; the rest are Meta's own CDNs. Any
 * other host is refused, so a url in a response can never phish the key.
 */
const MEDIA_HOST_SUFFIXES = [
  'fbsbx.com',
  'whatsapp.com',
  'whatsapp.net',
  'facebook.com',
  'fbcdn.net',
];

export function isAllowedMediaHost(url: URL): boolean {
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return MEDIA_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

/** Redirect hops a media download may follow, each re-checked. */
const MAX_MEDIA_REDIRECTS = 3;

export interface AgentApiOptions {
  baseUrl?: string;
  /** Extra time on top of a poll's own `timeout` before we give up reading. */
  pollReadGraceMs?: number;
  /** Read timeout for sends/statuses. Generous: a send timeout is "unknown". */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Built by a factory provider in MaestroModule (base URL from
 * `MAESTRO_WA_AGENT_API_BASE`), so specs can point it at the fake server.
 */
export class WhatsAppAgentApiClient {
  private readonly baseUrl: string;
  private readonly pollReadGraceMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly mediaHostAllowed: (url: URL) => boolean;

  constructor(opts: AgentApiOptions = {}) {
    this.baseUrl = (opts.baseUrl || DEFAULT_AGENT_API_BASE).replace(/\/+$/, '');
    // The API's own origin is always allowed (the fake server in specs).
    const apiOrigin = new URL(this.baseUrl).origin;
    this.mediaHostAllowed = (u) =>
      u.origin === apiOrigin || isAllowedMediaHost(u);
    this.pollReadGraceMs = opts.pollReadGraceMs ?? 10_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.fetchImpl =
      opts.fetchImpl ??
      ((input: string | URL | Request, init?: RequestInit) =>
        fetch(input, init));
  }

  /**
   * One long poll. `offset` undefined = head at request time (never used by
   * the poller: an offset-less loop can miss messages, §2).
   */
  async getUpdates(
    apiKey: string,
    params: { offset?: string; limit?: number; timeout?: number },
    signal?: AbortSignal,
  ): Promise<AgentUpdatesResult> {
    const q = new URLSearchParams();
    if (params.offset !== undefined) {
      if (!isInt64String(params.offset)) {
        throw new Error('getUpdates: offset must be a signed 64-bit integer');
      }
      q.set('offset', params.offset);
    }
    q.set('limit', String(params.limit ?? 100));
    const timeout = params.timeout ?? 25;
    q.set('timeout', String(timeout));

    const res = await this.request(
      apiKey,
      'GET',
      `/updates?${q.toString()}`,
      undefined,
      timeout * 1000 + this.pollReadGraceMs,
      signal,
    );
    if (res.status === 204) return { status: 204 };

    const raw = res.body;
    const nextOffset = readNextOffset(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AgentApiError('api', res.status, null, 'unparseable body');
    }
    if (nextOffset === null) {
      throw new AgentApiError('api', res.status, null, 'missing next_offset');
    }
    const entry = (parsed as { entry?: unknown[] }).entry?.[0] as
      | { id?: unknown; changes?: Array<{ value?: Record<string, unknown> }> }
      | undefined;
    const value = entry?.changes?.[0]?.value ?? {};
    const messages = Array.isArray(value.messages)
      ? (value.messages as AgentInboundMessage[]).filter(
          (m) => m && typeof m.id === 'string' && typeof m.from === 'string',
        )
      : [];
    const contacts = Array.isArray(value.contacts)
      ? (value.contacts as AgentContact[])
      : [];
    return {
      status: 200,
      agentId:
        typeof entry?.id === 'string' || typeof entry?.id === 'number'
          ? String(entry.id)
          : null,
      contacts,
      messages,
      nextOffset,
    };
  }

  /** POST /messages, text. Returns the wamid. */
  async sendText(
    apiKey: string,
    to: string,
    body: string,
    opts: { previewUrl?: boolean } = {},
  ): Promise<{ messageId: string | null }> {
    const res = await this.request(
      apiKey,
      'POST',
      '/messages',
      {
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body, ...(opts.previewUrl ? { preview_url: true } : {}) },
      },
      this.requestTimeoutMs,
    );
    try {
      const parsed = JSON.parse(res.body) as {
        messages?: Array<{ id?: string }>;
      };
      return { messageId: parsed.messages?.[0]?.id ?? null };
    } catch {
      return { messageId: null };
    }
  }

  /**
   * POST /messages with a media object (§1). `caption` is dropped where
   * WhatsApp has none (audio, sticker) and cut to 1024; `filename` is sent
   * on a document only.
   */
  async sendMedia(
    apiKey: string,
    to: string,
    type: AgentMediaType,
    media: { id: string; caption?: string; filename?: string },
  ): Promise<{ messageId: string | null }> {
    const object: Record<string, string> = { id: media.id };
    const caption = media.caption?.trim();
    if (
      caption &&
      (type === 'image' || type === 'video' || type === 'document')
    ) {
      object.caption =
        caption.length > AGENT_CAPTION_MAX
          ? `${caption.slice(0, AGENT_CAPTION_MAX - 1)}…`
          : caption;
    }
    if (media.filename && type === 'document') object.filename = media.filename;
    const res = await this.request(
      apiKey,
      'POST',
      '/messages',
      { messaging_product: 'whatsapp', to, type, [type]: object },
      this.requestTimeoutMs,
    );
    try {
      const parsed = JSON.parse(res.body) as {
        messages?: Array<{ id?: string }>;
      };
      return { messageId: parsed.messages?.[0]?.id ?? null };
    } catch {
      return { messageId: null };
    }
  }

  /** GET /media/<id>: where the bytes are, their type, size and hex digest. */
  async getMediaMeta(apiKey: string, mediaId: string): Promise<AgentMediaMeta> {
    const res = await this.request(
      apiKey,
      'GET',
      `/media/${encodeURIComponent(mediaId)}`,
      undefined,
      this.requestTimeoutMs,
    );
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(res.body) as Record<string, unknown>;
    } catch {
      throw new AgentApiError('api', res.status, null, 'unparseable body');
    }
    if (typeof parsed.url !== 'string' || !parsed.url) {
      throw new AgentApiError('api', res.status, null, 'media has no url');
    }
    return {
      id: typeof parsed.id === 'string' ? parsed.id : mediaId,
      url: parsed.url,
      mimeType: typeof parsed.mime_type === 'string' ? parsed.mime_type : null,
      sha256Hex: typeof parsed.sha256 === 'string' ? parsed.sha256 : null,
      fileSize: typeof parsed.file_size === 'number' ? parsed.file_size : null,
    };
  }

  /**
   * Fetch a media `url` with the same bearer (§4 Download media). Streams
   * with a hard cap (`maxBytes`, the per-type limit) and checks the bytes
   * against WhatsApp's digest: the inbound Base64 one when given, else the
   * hex one from GET /media. Only Meta hosts (or this client's own API host)
   * ever see the key; every redirect hop is re-checked.
   */
  async downloadMedia(
    apiKey: string,
    url: string,
    opts: {
      maxBytes: number;
      sha256Base64?: string | null;
      sha256Hex?: string | null;
    },
  ): Promise<{ buffer: Buffer; contentType: string | null }> {
    let current = url;
    for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
      let parsed: URL;
      try {
        parsed = new URL(current);
      } catch {
        throw new AgentMediaError('host_refused');
      }
      if (!this.mediaHostAllowed(parsed)) {
        throw new AgentMediaError('host_refused');
      }
      const timeout = AbortSignal.timeout(this.requestTimeoutMs * 2);
      let res: Response;
      try {
        res = await this.fetchImpl(parsed.href, {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
          redirect: 'manual',
          signal: timeout,
        });
      } catch {
        if (timeout.aborted) throw new AgentApiError('timeout', 0, null);
        throw new AgentApiError('network', 0, null);
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!location) throw new AgentApiError('api', res.status, null);
        current = new URL(location, parsed).href;
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        const body = await res.text().catch(() => '');
        throw parseError(res.status, body);
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > opts.maxBytes) {
        await res.body?.cancel().catch(() => undefined);
        throw new AgentMediaError('too_large');
      }
      const buffer = await readCapped(res, opts.maxBytes);
      const digest = createHash('sha256').update(buffer);
      const raw = digest.digest();
      if (opts.sha256Base64) {
        if (raw.toString('base64') !== opts.sha256Base64.trim()) {
          throw new AgentMediaError('sha_mismatch');
        }
      } else if (opts.sha256Hex) {
        if (raw.toString('hex') !== opts.sha256Hex.trim().toLowerCase()) {
          throw new AgentMediaError('sha_mismatch');
        }
      }
      return { buffer, contentType: res.headers.get('content-type') };
    }
    throw new AgentApiError('api', 0, null, 'too many redirects');
  }

  /** POST /media, multipart (§4). Returns the id to send. */
  async uploadMedia(
    apiKey: string,
    buffer: Buffer,
    mimeType: string,
    filename: string,
  ): Promise<{ id: string }> {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimeType);
    form.append(
      'file',
      new Blob([new Uint8Array(buffer)], { type: mimeType }),
      filename,
    );
    const res = await this.request(
      apiKey,
      'POST',
      '/media',
      form,
      this.requestTimeoutMs * 2,
    );
    try {
      const parsed = JSON.parse(res.body) as { id?: unknown };
      if (typeof parsed.id === 'string' && parsed.id) return { id: parsed.id };
    } catch {
      // fall through
    }
    throw new AgentApiError('api', res.status, null, 'upload returned no id');
  }

  /** POST /statuses: mark read, optionally with a typing indicator (§3). */
  async markRead(
    apiKey: string,
    messageId: string,
    opts: { typing?: boolean } = {},
  ): Promise<void> {
    await this.request(
      apiKey,
      'POST',
      '/statuses',
      {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: messageId,
        ...(opts.typing ? { typing_indicator: { type: 'text' } } : {}),
      },
      this.requestTimeoutMs,
    );
  }

  private async request(
    apiKey: string,
    method: 'GET' | 'POST',
    path: string,
    json: unknown,
    readTimeoutMs: number,
    outer?: AbortSignal,
  ): Promise<{ status: number; body: string }> {
    const timeout = AbortSignal.timeout(readTimeoutMs);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    let res: Response;
    let body: string;
    const isForm = json instanceof FormData;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          // A multipart body sets its own Content-Type (with the boundary).
          ...(json !== undefined && !isForm
            ? { 'Content-Type': 'application/json' }
            : {}),
        },
        ...(isForm
          ? { body: json }
          : json !== undefined
            ? { body: JSON.stringify(json) }
            : {}),
        signal,
      });
      body = await res.text();
    } catch {
      // The underlying error can quote the request; never rethrow it.
      if (outer?.aborted) throw new AgentApiError('aborted', 0, null);
      if (timeout.aborted) throw new AgentApiError('timeout', 0, null);
      throw new AgentApiError('network', 0, null);
    }
    if (res.status >= 200 && res.status < 300) {
      return { status: res.status, body };
    }
    throw parseError(res.status, body);
  }
}

/** Read a response body, refusing past `maxBytes` (the stream is cancelled). */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>;
    try {
      step = await reader.read();
    } catch {
      throw new AgentApiError('network', 0, null);
    }
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new AgentMediaError('too_large');
    }
    chunks.push(Buffer.from(step.value));
  }
  return Buffer.concat(chunks);
}

/** Map the error envelope (§5) to a typed error. Never echoes the request. */
export function parseError(http: number, body: string): AgentApiError {
  try {
    const e = (
      JSON.parse(body) as {
        error?: {
          code?: unknown;
          error_data?: { details?: unknown };
          fbtrace_id?: unknown;
        };
      }
    ).error;
    const code = typeof e?.code === 'number' ? e.code : null;
    const details =
      typeof e?.error_data?.details === 'string'
        ? e.error_data.details.slice(0, 300)
        : undefined;
    const trace = typeof e?.fbtrace_id === 'string' ? e.fbtrace_id : undefined;
    return new AgentApiError('api', http, code, details, trace);
  } catch {
    return new AgentApiError('api', http, null);
  }
}
