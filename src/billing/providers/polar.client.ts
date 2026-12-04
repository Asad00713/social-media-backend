import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';

/**
 * Where the Polar API lives, from the environment.
 *
 * Deliberately NOT a module constant, for the same reason
 * `paddle.client.ts` made the same choice: Polar runs sandbox and production
 * on DIFFERENT HOSTS (`sandbox-api.polar.sh` vs `api.polar.sh`), so a
 * hard-coded base is a hard-coded environment — and this repo has already
 * shipped that bug once, when `PINTEREST_USE_SANDBOX=true` reached production.
 *
 * No default. A missing variable fails loudly at the first call rather than
 * quietly billing real cards from a developer's machine, or quietly billing
 * nothing in production.
 */
export const POLAR_API_BASE_ENV = 'POLAR_API_BASE';
export const POLAR_API_KEY_ENV = 'POLAR_API_KEY';

/** Sandbox and live hosts, for the setup error message and for tests. */
export const POLAR_SANDBOX_BASE = 'https://sandbox-api.polar.sh';
export const POLAR_LIVE_BASE = 'https://api.polar.sh';

/** A call that takes longer than this is cancelled, not left to hang. */
export const POLAR_REQUEST_TIMEOUT_MS = 10_000;

/**
 * The API version this adapter is written against.
 *
 * Sent on every request, and this is not optional housekeeping. Polar's
 * versioning doc: "Set the version with the `Polar-Version` request header",
 * and an integration that omits it floats on whatever "Current" is — a
 * pointer that MOVES at each quarterly release. So an unpinned adapter can
 * have its response shapes changed without a single line of this repo
 * changing.
 *
 * The matching consequence is worth knowing when this is next bumped: a
 * malformed, unknown or withdrawn version is a **404**, not a 400. So a typo
 * here does not look like a bad header; it looks like every endpoint having
 * vanished.
 */
export const POLAR_API_VERSION = '2026-10';

/** Polar's error body: FastAPI-shaped, `{ detail }` or `{ error, detail }`. */
interface PolarErrorBody {
  error?: string;
  detail?: unknown;
}

/** One entry of a FastAPI 422 body: where (`loc`) and what (`msg`). */
export interface PolarFieldError {
  loc: string[];
  msg: string;
}

/**
 * Polar answered 422: it refused a value we sent.
 *
 * Still a 500 to any caller that does not catch it (the same as every other
 * Polar failure), because almost every body we send is built by us, not typed
 * by a person. A caller that forwards what a person typed (billing details)
 * catches this one and reports the field instead.
 */
export class PolarValidationError extends InternalServerErrorException {
  constructor(
    message: string,
    readonly fields: PolarFieldError[],
  ) {
    super(message);
    this.name = 'PolarValidationError';
  }
}

/**
 * Thin HTTP client for the Polar API.
 *
 * Separate from the adapter so the adapter's logic can be tested without
 * network access, and so the auth header, the version header and the error
 * shape are each stated once.
 *
 * `@polar-sh/sdk` is deliberately not used. The API is plain HTTP with a
 * published OpenAPI document, the official client is still an ALPHA whose
 * surface moves on its own schedule, and the only genuinely subtle part —
 * webhook signature verification — lives in `polar-signature.util.ts` where it
 * is tested directly against both of Polar's key derivations.
 */
@Injectable()
export class PolarClient {
  private readonly logger = new Logger(PolarClient.name);

  /** The configured base, without a trailing slash. */
  base(): string {
    const raw = process.env[POLAR_API_BASE_ENV];
    if (!raw) {
      throw new InternalServerErrorException(
        `${POLAR_API_BASE_ENV} is not set; billing cannot reach Polar. ` +
          `Use ${POLAR_SANDBOX_BASE} for sandbox or ${POLAR_LIVE_BASE} for live.`,
      );
    }
    return raw.replace(/\/+$/, '');
  }

  private key(): string {
    const key = process.env[POLAR_API_KEY_ENV];
    if (!key) {
      throw new InternalServerErrorException(
        `${POLAR_API_KEY_ENV} is not set; billing cannot reach Polar.`,
      );
    }
    return key;
  }

  /**
   * Polar's paths carry a `/v1` prefix and most collection routes end in a
   * TRAILING SLASH (`/v1/checkouts/`, `/v1/customers/`). Both are preserved
   * from the caller's path rather than normalised away: Polar's router
   * distinguishes them, and silently stripping one turns a working call into a
   * redirect or a 404.
   */
  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    bearer?: string,
  ): Promise<T> {
    const url = `${this.base()}/${path.replace(/^\/+/, '')}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer ?? this.key()}`,
          'Polar-Version': POLAR_API_VERSION,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(POLAR_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if ((err as { name?: unknown } | null)?.name === 'TimeoutError') {
        throw new InternalServerErrorException(
          `Polar ${method} ${path} timed out after ${POLAR_REQUEST_TIMEOUT_MS}ms`,
        );
      }
      throw err;
    }

    const text = await res.text();
    const parsed: unknown = text ? safeJson(text) : {};

    if (!res.ok) {
      const detail = describeError(parsed, res.status);

      // A sandbox token against the live host (or the reverse) fails here, and
      // the host is the thing worth naming: the token looks correct because it
      // IS correct, just for the other environment.
      if (res.status === 401 || res.status === 403) {
        throw new InternalServerErrorException(
          `Polar rejected the credentials (${detail}). ` +
            `Check that ${POLAR_API_KEY_ENV} belongs to the environment at ${this.base()}.`,
        );
      }

      // Polar answers 404 for an unknown API VERSION as well as for a missing
      // resource, and the two look identical at the call site. Naming the
      // pinned version here is what stops a version bump being debugged as a
      // missing subscription.
      if (res.status === 404) {
        throw new InternalServerErrorException(
          `Polar ${method} ${path} returned 404 (${detail}). ` +
            `This is either a missing resource or an unknown Polar-Version ` +
            `(sending "${POLAR_API_VERSION}").`,
        );
      }

      if (res.status === 422) {
        throw new PolarValidationError(
          `Polar ${method} ${path} failed: ${detail}`,
          fieldErrorsOf(parsed),
        );
      }

      throw new InternalServerErrorException(
        `Polar ${method} ${path} failed: ${detail}`,
      );
    }

    return parsed as T;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }
  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }
  patch<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('PATCH', path, body);
  }
  delete<T>(path: string): Promise<T> {
    return this.request<T>('DELETE', path);
  }

  /**
   * A PATCH made AS THE CUSTOMER, with a customer-session token instead of
   * the organization key: the `/v1/customer-portal/*` routes accept nothing
   * else, and they are the only ones that can set `billing_name`.
   */
  patchAsCustomer<T>(
    path: string,
    body: unknown,
    customerToken: string,
  ): Promise<T> {
    return this.request<T>('PATCH', path, body, customerToken);
  }
}

/** The per-field entries of a FastAPI 422 body; empty when it has none. */
function fieldErrorsOf(parsed: unknown): PolarFieldError[] {
  const detail = (parsed as PolarErrorBody | null)?.detail;
  if (!Array.isArray(detail)) return [];
  return detail.flatMap((entry) => {
    const e = entry as { loc?: unknown; msg?: unknown } | null;
    if (!Array.isArray(e?.loc) || typeof e?.msg !== 'string') return [];
    return [{ loc: e.loc.map(String), msg: e.msg }];
  });
}

/**
 * Parse, or keep the raw text.
 *
 * A non-JSON error body — an HTML gateway page from a proxy, say — must not
 * turn a billing failure into an unhandled `SyntaxError` whose message says
 * nothing about Polar.
 */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { detail: text.slice(0, 200) };
  }
}

/**
 * The most useful sentence available from a Polar error body.
 *
 * Polar is FastAPI-shaped, so `detail` is sometimes a string and sometimes an
 * array of per-field validation objects. Both are flattened here rather than
 * interpolated raw: a bare `${detail}` on the array form prints
 * `[object Object]`, which is how a precise 422 about one wrong field becomes
 * an error message that identifies nothing.
 */
function describeError(parsed: unknown, status: number): string {
  const body = parsed as PolarErrorBody | null;
  const detail = body?.detail;

  if (typeof detail === 'string' && detail.length > 0) return detail;

  if (Array.isArray(detail)) {
    const parts = detail
      .map((entry) => {
        const e = entry as { loc?: unknown[]; msg?: unknown } | null;
        const where = Array.isArray(e?.loc) ? e?.loc.join('.') : null;
        const msg = typeof e?.msg === 'string' ? e.msg : null;
        if (where && msg) return `${where}: ${msg}`;
        return msg ?? where ?? null;
      })
      .filter((p): p is string => Boolean(p));
    if (parts.length > 0) return parts.join('; ');
  }

  if (typeof body?.error === 'string' && body.error.length > 0) {
    return body.error;
  }

  return `HTTP ${status}`;
}
