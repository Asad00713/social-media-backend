import { Inject, Injectable, Logger } from '@nestjs/common';
import { MARKETING_CONFIG, type MarketingConfig } from '../marketing.config';

/**
 * A typed client for the parts of the Sender.net v2 API the marketing sync
 * uses. Hand-written: Sender publishes no maintained Node SDK, and this is a
 * dozen JSON calls over `fetch`.
 *
 * Facts it relies on were checked against the live API on 2026-12-13 and are
 * recorded in docs/superpowers/specs/2026-12-13-marketing-sender-sync-design.md
 * (upsert semantics, sticky unsubscribe, `limit` as the page size, 404 shape).
 *
 * Secrets: the token only ever goes into the Authorization header. Errors and
 * logs carry the operation name and HTTP status, never the URL (it can hold
 * an email), the token, or Sender's message unredacted.
 */

export const SENDER_BASE_URL = 'https://api.sender.net/v2';

/** fetch + sleep, injectable so specs never touch the network or the clock. */
export interface SenderHttp {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
}

export const SENDER_HTTP = 'SENDER_HTTP';

export const defaultSenderHttp: SenderHttp = {
  fetch: (input: string | URL | Request, init?: RequestInit) =>
    globalThis.fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Per-request timeout. */
export const SENDER_TIMEOUT_MS = 15_000;
/** Retries after a 429, each waiting Retry-After. */
export const SENDER_MAX_429_RETRIES = 3;
/** Wait when a 429 names no Retry-After (the window is one minute). */
export const DEFAULT_RETRY_AFTER_MS = 60_000;
/** Never wait longer than this on one 429. */
export const MAX_RETRY_AFTER_MS = 120_000;

export type SenderFieldType = 'text' | 'number' | 'datetime';

export interface SenderField {
  id: string | null;
  title: string;
  /** The key a subscriber payload uses, e.g. `{{plan}}`. */
  name: string;
  type: string;
}

export interface SenderGroup {
  id: string;
  title: string;
}

export interface SenderPage<T> {
  items: T[];
  lastPage: number;
}

export interface SenderSubscriberStatus {
  email: string;
  /** `status.email`: active | unsubscribed | bounced | spam_reported | … */
  status: string;
}

export interface UpsertSubscriberInput {
  email: string;
  firstname: string;
  lastname: string;
  /** Keyed by the Sender field NAME (`{{title}}`). */
  fields: Record<string, string | number>;
  groups: string[];
}

export class SenderDisabledError extends Error {
  constructor() {
    super('Sender sync is disabled (SENDER_API_TOKEN is not set)');
    this.name = 'SenderDisabledError';
  }
}

export class SenderApiError extends Error {
  constructor(
    readonly op: string,
    /** 0 for a network error or timeout. */
    readonly status: number,
    detail: string,
  ) {
    super(`Sender ${op} failed (${status || 'network'}): ${detail}`);
    this.name = 'SenderApiError';
  }

  /** Worth retrying later: rate limit, server error, network. */
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

const EMAIL_RE = /[^\s"'<>@]+@[^\s"'<>@]+\.[^\s"'<>@]+/g;

/** Cut to a short, email-free, token-free line. */
export function redact(text: string, token: string | null): string {
  let out = text;
  if (token) out = out.split(token).join('[token]');
  return out
    .replace(/Bearer\s+\S+/gi, 'Bearer [token]')
    .replace(EMAIL_RE, '[email]')
    .slice(0, 300);
}

interface RawResponse {
  status: number;
  json: unknown;
}

@Injectable()
export class SenderClient {
  private readonly logger = new Logger(SenderClient.name);

  constructor(
    @Inject(MARKETING_CONFIG) private readonly config: MarketingConfig,
    @Inject(SENDER_HTTP) private readonly http: SenderHttp,
  ) {}

  get enabled(): boolean {
    return this.config.token !== null;
  }

  // ---- subscribers -------------------------------------------------------

  /** POST /subscribers: an upsert (201 new, 200 existing). Groups are additive. */
  async upsertSubscriber(
    input: UpsertSubscriberInput,
  ): Promise<{ id: string | null }> {
    const res = await this.request('upsertSubscriber', 'POST', '/subscribers', {
      email: input.email,
      firstname: input.firstname,
      lastname: input.lastname,
      fields: input.fields,
      groups: input.groups,
      // v1: a backfill must never fire Sender automations at every user.
      trigger_automation: false,
    });
    const data = (res.json as { data?: { id?: unknown } } | null)?.data;
    return { id: typeof data?.id === 'string' ? data.id : null };
  }

  /**
   * PATCH UNSUBSCRIBED. Sticky in Sender: later upserts keep it.
   *
   * `ref` is the subscriber's Sender id whenever we have one, the email only
   * as a fallback: Sentry records outgoing fetch URLs as breadcrumbs, and an
   * id in the path carries no personal data (instrument.ts strips Sender
   * paths as well, belt and braces).
   */
  unsubscribe(ref: string): Promise<'ok' | 'not_found'> {
    return this.patchStatus('unsubscribe', ref, 'UNSUBSCRIBED');
  }

  /**
   * PATCH `subscriber_status: ACTIVE`: the ONLY place our code can
   * re-subscribe anyone. Its one caller is the processor's re-opt-in branch,
   * reached only from the user's own PUT /users/me/marketing-emails
   * (pinned by marketing-active-invariant.spec.ts).
   */
  reactivate(ref: string): Promise<'ok' | 'not_found'> {
    return this.patchStatus('reactivate', ref, 'ACTIVE');
  }

  /**
   * GET /subscribers/{id|email}: `status.email` (active, unsubscribed,
   * bounced, spam_reported, ...), or null when Sender does not hold them.
   */
  async getSubscriberStatus(ref: string): Promise<string | null> {
    const res = await this.request(
      'getSubscriber',
      'GET',
      `/subscribers/${encodeURIComponent(ref)}`,
      undefined,
      { allow404: true },
    );
    if (res.status === 404) return null;
    const status = (
      res.json as { data?: { status?: { email?: unknown } } } | null
    )?.data?.status?.email;
    return typeof status === 'string' ? status.toLowerCase() : '';
  }

  /**
   * DELETE /subscribers: 202, also for an address Sender does not hold. A 404
   * is accepted too: either way the subscriber is gone. The emails travel in
   * the body, never in the URL.
   */
  async deleteSubscribers(emails: string[]): Promise<void> {
    if (emails.length === 0) return;
    await this.request(
      'deleteSubscribers',
      'DELETE',
      '/subscribers',
      { subscribers: emails },
      { allow404: true },
    );
  }

  /** GET /subscribers, `limit` is the page size (verified; max 1000). */
  async listSubscribers(
    page: number,
    limit: number,
  ): Promise<SenderPage<SenderSubscriberStatus>> {
    const res = await this.request(
      'listSubscribers',
      'GET',
      `/subscribers?page=${page}&limit=${limit}`,
    );
    const body = res.json as {
      data?: Array<{ email?: unknown; status?: { email?: unknown } }>;
      meta?: { last_page?: unknown };
    } | null;
    const items = (body?.data ?? [])
      .filter((s) => typeof s.email === 'string')
      .map((s) => ({
        email: (s.email as string).trim().toLowerCase(),
        status:
          typeof s.status?.email === 'string'
            ? s.status.email.toLowerCase()
            : '',
      }));
    return { items, lastPage: lastPageOf(body?.meta) };
  }

  // ---- fields and groups -------------------------------------------------

  async listFields(page: number): Promise<SenderPage<SenderField>> {
    const res = await this.request(
      'listFields',
      'GET',
      `/fields?page=${page}&limit=100`,
    );
    const body = res.json as {
      data?: Array<Record<string, unknown>>;
      meta?: { last_page?: unknown };
    } | null;
    const items = (body?.data ?? []).map((f) => ({
      id: typeof f.id === 'string' ? f.id : null,
      title: str(f.title, ''),
      name: str(f.name, ''),
      type: str(f.type, ''),
    }));
    return { items, lastPage: lastPageOf(body?.meta) };
  }

  async createField(
    title: string,
    type: SenderFieldType,
  ): Promise<SenderField> {
    const res = await this.request('createField', 'POST', '/fields', {
      title,
      type,
    });
    const d = (res.json as { data?: Record<string, unknown> } | null)?.data;
    if (!d || typeof d.name !== 'string') {
      throw new SenderApiError('createField', res.status, 'no field in reply');
    }
    return {
      id: typeof d.id === 'string' ? d.id : null,
      title: str(d.title, title),
      name: d.name,
      type: str(d.type, type),
    };
  }

  async listGroups(page: number): Promise<SenderPage<SenderGroup>> {
    const res = await this.request(
      'listGroups',
      'GET',
      `/groups?page=${page}&limit=100`,
    );
    const body = res.json as {
      data?: Array<Record<string, unknown>>;
      meta?: { last_page?: unknown };
    } | null;
    const items = (body?.data ?? [])
      .filter((g) => typeof g.id === 'string')
      .map((g) => ({ id: g.id as string, title: str(g.title, '') }));
    return { items, lastPage: lastPageOf(body?.meta) };
  }

  async createGroup(title: string): Promise<SenderGroup> {
    const res = await this.request('createGroup', 'POST', '/groups', {
      title,
    });
    const d = (res.json as { data?: Record<string, unknown> } | null)?.data;
    if (!d || typeof d.id !== 'string') {
      throw new SenderApiError('createGroup', res.status, 'no group in reply');
    }
    return { id: d.id, title: str(d.title, title) };
  }

  // ---- transport ---------------------------------------------------------

  private async patchStatus(
    op: string,
    ref: string,
    status: 'UNSUBSCRIBED' | 'ACTIVE',
  ): Promise<'ok' | 'not_found'> {
    const res = await this.request(
      op,
      'PATCH',
      `/subscribers/${encodeURIComponent(ref)}`,
      { subscriber_status: status, trigger_automation: false },
      { allow404: true },
    );
    return res.status === 404 ? 'not_found' : 'ok';
  }

  private async request(
    op: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    opts: { allow404?: boolean } = {},
  ): Promise<RawResponse> {
    const token = this.config.token;
    if (token === null) throw new SenderDisabledError();

    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.http.fetch(`${SENDER_BASE_URL}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(SENDER_TIMEOUT_MS),
        });
      } catch (error) {
        const detail =
          error instanceof Error ? `${error.name}: ${error.message}` : 'error';
        throw new SenderApiError(op, 0, redact(detail, token));
      }

      if (response.status === 429) {
        const waitMs = retryAfterMs(response.headers.get('retry-after'));
        if (attempt < SENDER_MAX_429_RETRIES) {
          this.logger.warn(
            `Sender ${op}: rate limited, waiting ${Math.round(waitMs / 1000)}s (retry ${attempt + 1}/${SENDER_MAX_429_RETRIES})`,
          );
          await this.http.sleep(waitMs);
          continue;
        }
        throw new SenderApiError(op, 429, 'rate limited after retries');
      }

      const json = await readJson(response);
      if (response.ok || (opts.allow404 && response.status === 404)) {
        return { status: response.status, json };
      }
      const message =
        (json as { message?: unknown } | null)?.message ?? response.statusText;
      throw new SenderApiError(
        op,
        response.status,
        redact(typeof message === 'string' ? message : 'error', token),
      );
    }
  }
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function retryAfterMs(header: string | null): number {
  const seconds = header === null ? NaN : Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
}

function lastPageOf(meta: { last_page?: unknown } | undefined): number {
  const n = Number(meta?.last_page);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
