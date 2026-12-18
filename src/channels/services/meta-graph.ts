import { Logger } from '@nestjs/common';

export const WHATSAPP_GRAPH_DEFAULT_VERSION = 'v27.0';

const GRAPH_VERSION_PATTERN = /^v\d+\.\d+$/;
const logger = new Logger('WhatsAppGraph');
const warnedVersions = new Set<string>();

/**
 * The Graph API version every WhatsApp call uses. Read from the environment on
 * every call (never captured at import) so a change to `WHATSAPP_GRAPH_VERSION`
 * and a test that sets it both take effect immediately. A malformed value falls
 * back to the default and logs one warning per distinct bad value. An empty or
 * whitespace-only value counts as unset (`.env.example` ships it blank), so it
 * returns the default silently.
 */
export function whatsappGraphVersion(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = env.WHATSAPP_GRAPH_VERSION;
  if (raw === undefined || raw.trim() === '') {
    return WHATSAPP_GRAPH_DEFAULT_VERSION;
  }
  if (GRAPH_VERSION_PATTERN.test(raw)) return raw;
  if (!warnedVersions.has(raw)) {
    warnedVersions.add(raw);
    logger.warn(
      `Ignoring malformed WHATSAPP_GRAPH_VERSION ${JSON.stringify(raw)}; using ${WHATSAPP_GRAPH_DEFAULT_VERSION}`,
    );
  }
  return WHATSAPP_GRAPH_DEFAULT_VERSION;
}

export function whatsappGraphBase(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `https://graph.facebook.com/${whatsappGraphVersion(env)}`;
}

/**
 * A Graph error that carries Meta's numeric code. Callers branch on `code` rather
 * than pattern-matching `message`, which is prose Meta is free to reword or
 * localise.
 */
export class WhatsAppApiError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'WhatsAppApiError';
  }
}

export interface MetaGraphErrorInit {
  httpStatus: number;
  code: number | null;
  subcode: number | null;
  type: string | null;
  message: string;
  userTitle: string | null;
  userMessage: string | null;
  fbtraceId: string | null;
  /** The underlying error, when the failure is not a Graph envelope. */
  cause?: unknown;
}

/** A failed Graph call with every field Meta returns in its `error` envelope. */
export class MetaGraphError extends WhatsAppApiError {
  readonly httpStatus: number;
  readonly subcode: number | null;
  readonly type: string | null;
  readonly userTitle: string | null;
  readonly userMessage: string | null;
  readonly fbtraceId: string | null;

  constructor(init: MetaGraphErrorInit) {
    super(init.message, init.code, init.cause);
    this.name = 'MetaGraphError';
    this.httpStatus = init.httpStatus;
    this.subcode = init.subcode;
    this.type = init.type;
    this.userTitle = init.userTitle;
    this.userMessage = init.userMessage;
    this.fbtraceId = init.fbtraceId;
  }
}

const asNumber = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const asString = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

export function metaGraphErrorFrom(
  httpStatus: number,
  body: unknown,
  fallbackMessage: string,
): MetaGraphError {
  const raw =
    body && typeof body === 'object'
      ? (body as { error?: unknown }).error
      : undefined;
  const error =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return new MetaGraphError({
    httpStatus,
    code: asNumber(error.code),
    subcode: asNumber(error.error_subcode),
    type: asString(error.type),
    message: asString(error.message) ?? fallbackMessage,
    userTitle: asString(error.error_user_title),
    userMessage: asString(error.error_user_msg),
    fbtraceId: asString(error.fbtrace_id),
  });
}

/** A call that never got an HTTP response (DNS, reset, timeout). */
export function metaNetworkError(err: unknown): MetaGraphError {
  return new MetaGraphError({
    httpStatus: 0,
    code: null,
    subcode: null,
    type: 'NETWORK',
    message: err instanceof Error ? err.message : String(err),
    userTitle: null,
    userMessage: null,
    fbtraceId: null,
    cause: err,
  });
}

export function isMetaGraphError(err: unknown): err is MetaGraphError {
  return err instanceof MetaGraphError;
}

/**
 * Graph error codes worth retrying: rate limits and throttling (4, 17, 341,
 * 613, 80007, 130429) and Meta's own temporary faults (1, 2, 131000).
 */
export const TRANSIENT_GRAPH_CODES: ReadonlySet<number> = new Set([
  1, 2, 4, 17, 341, 613, 80007, 130429, 131000,
]);

/**
 * True when the same call may succeed later: no HTTP response at all (network,
 * timeout), a 5xx, or a code in `TRANSIENT_GRAPH_CODES`. Anything else (a bad
 * request, a permission, an expired token) will fail the same way again.
 */
export function isTransientMetaGraphError(err: unknown): boolean {
  return (
    isMetaGraphError(err) &&
    (err.httpStatus === 0 ||
      err.httpStatus >= 500 ||
      TRANSIENT_GRAPH_CODES.has(err.code ?? -1))
  );
}
