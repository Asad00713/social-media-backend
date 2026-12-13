/**
 * Typed client for the WhatsApp Agent Platform API ("Third-Party Agents"),
 * Developer Manual v1 (25 Aug 2026). The whole beta surface is isolated here:
 * if WhatsApp changes an endpoint, a code or a limit, this is the one file.
 *
 * v1 uses three endpoints: GET /updates (long poll), POST /messages (text)
 * and POST /statuses (read receipt + typing). Media is not wired yet (v1 is
 * text only; see `whatsapp-agent.transport.ts`).
 *
 * The API key is a bearer secret. It is only ever placed in the
 * `Authorization` header and is never part of an error message, a log line or
 * a thrown value -- `AgentApiError` carries the status, the numeric code,
 * WhatsApp's `details` and `fbtrace_id`, nothing else.
 */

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

  constructor(opts: AgentApiOptions = {}) {
    this.baseUrl = (opts.baseUrl || DEFAULT_AGENT_API_BASE).replace(/\/+$/, '');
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
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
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
