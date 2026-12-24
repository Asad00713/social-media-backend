/**
 * Last-line guard: no credential leaves the server inside a tool result.
 *
 * Audit 2026-12-24: no tool builds a result with a token, invite link, portal
 * URL, OAuth URL or key in it. Two paths can still carry one by accident:
 *  - a thrown provider error, whose message runTool returns verbatim — an
 *    HTTP client error can quote the request URL, `?access_token=…` included;
 *  - free text from outside (inbox messages, Slack/Discord history, web
 *    results), where someone may have pasted a key or a private link.
 * So runTool passes every result and every error through `redactSecretsDeep`.
 *
 * Deliberately narrow: it targets credentials, not every long string. Media
 * URLs (Unsplash `ixid`, R2/S3 presigned `X-Amz-*`, Meta/Discord CDN `oh`/`hm`)
 * are left alone, because the UI renders images from the same result.
 */

export const REDACTED = '[redacted]';

/** Query parameters that are a credential wherever they appear. */
const SECRET_PARAMS =
  /([?&#](?:access_token|refresh_token|id_token|client_secret|api[_-]?key|apikey|key|token|secret|password|invite_token|share_token)=)[^&#\s"'<>]+/gi;

/** `code` / `state` are only secret inside an OAuth authorize/callback URL. */
const OAUTH_URL =
  /https?:\/\/[^\s"'<>]*(?:client_id|redirect_uri)=[^\s"'<>]*/gi;
const OAUTH_PARAMS = /([?&#](?:code|state)=)[^&#\s"'<>]+/gi;

/** Well-known credential shapes, by prefix. */
const KEY_SHAPES: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g, // Anthropic
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI-style
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, // Stripe secret/restricted
  /\bwhsec_[A-Za-z0-9+/=_-]{10,}/g, // Stripe / Svix webhook secret
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bxapp-[A-Za-z0-9-]{10,}/g, // Slack app token
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bgsk_[A-Za-z0-9]{20,}/g, // Groq
  /\btvly-[A-Za-z0-9_-]{10,}/g, // Tavily
  /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{8,}/g, // Resend
  /\bEAA[A-Za-z0-9]{30,}/g, // Meta user/page access token
  /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/g, // Telegram bot token
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];

/** `Authorization: Bearer …` / `Bearer …` in an error message. */
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g;

/** The app's own private-link paths: invite, connect link, report share. */
function appLinkPattern(): RegExp | null {
  const origins = [process.env.FRONTEND_URL, process.env.APP_URL]
    .map((o) => (o ?? '').trim().replace(/\/+$/, ''))
    .filter((o) => /^https?:\/\//.test(o))
    .map((o) => o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!origins.length) return null;
  return new RegExp(
    `((?:${origins.join('|')})/(?:join|c|r|invite)/)[^\\s"'<>?#]+`,
    'gi',
  );
}

/** Redact credentials from one string. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text.replace(SECRET_PARAMS, `$1${REDACTED}`);
  out = out.replace(OAUTH_URL, (url) =>
    url.replace(OAUTH_PARAMS, `$1${REDACTED}`),
  );
  for (const re of KEY_SHAPES) out = out.replace(re, REDACTED);
  out = out.replace(BEARER, `$1 ${REDACTED}`);
  const appLinks = appLinkPattern();
  if (appLinks) out = out.replace(appLinks, `$1${REDACTED}`);
  return out;
}

/**
 * Redact every string inside a tool result (objects and arrays walked; keys
 * left as they are). Returns a new value; the input is not mutated.
 */
export function redactSecretsDeep<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return redactSecrets(value) as T;
  if (depth > 20 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v: unknown) => redactSecretsDeep(v, depth + 1)) as T;
  }
  // Dates and other class instances serialise on their own; leave them.
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecretsDeep(v, depth + 1);
  }
  return out as T;
}
