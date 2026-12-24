/**
 * Routes whose URL carries a credential or personal data (a phone number), in
 * the path or the query. A request URL is persisted to the logs table for
 * every failed request (4xx included) and read by admins, so a bearer token or
 * a stranger's number in it must never reach that table.
 *
 * Each entry keeps the route prefix and replaces the credential.
 */
const TOKEN_IN_PATH: Array<[RegExp, string]> = [
  // Channel connect links: /public/connect-links/<raw token>[/<platform>/start]
  [/(\/public\/connect-links\/)[^/?#\s]+/gi, '$1[redacted]'],
  // ...and the Facebook selection id in their query
  // (/public/connect-links/<token>/facebook/pages?selection=<id>): it is
  // single use, but until used it lists the client's Pages.
  [
    /(\/public\/connect-links\/[^?#\s]*\?(?:[^#\s]*&)?selection=)[^&#\s]+/gi,
    '$1[redacted]',
  ],
  // WhatsApp thread keys (<channel>:<phone number id>:<digits>, or its
  // %3A-encoded form) carry the contact's number: /dms/<key>[/template], and the delete route
  // /dms/conversation/<key>
  [/(\/dms\/(?:conversation\/)?)[^/?#\s]+/gi, '$1[redacted]'],
];

/**
 * A contacts search URL, up to its query: the inbox contacts list and export
 * (/inbox/workspaces/:id/contacts[/export]), the WhatsApp New message search
 * (/inbox/workspaces/:id/whatsapp/channels/:id/contacts) and a campaign's
 * people and results (/whatsapp-campaigns/workspaces/:id/:id/people). Their `q`
 * carries a name, email or phone number, and the list's `cursor` is base64url
 * JSON of the last contact's lower-cased name, so both are redacted.
 *
 * Any case (Express routes case-insensitively) and any trailing slashes
 * (Express 5 routes non-strict). Not anchored to the inbox prefix: it runs
 * over free text (messages, stacks, Sentry URLs), and an extra `/contacts`
 * route getting its `q` or `cursor` redacted can only over-redact.
 * `/contacts/tags` is not
 * matched: the `?` must follow `contacts`, `export` or the slashes.
 *
 * Linear: one literal anchor, and the query `[^#\s]*` never has to give back.
 */
const CONTACTS_SEARCH_URL =
  /(\/(?:contacts(?:\/export)?|people|results)\/*\?)([^#\s]*)/gi;

/** Replaces a whole query whose keys cannot be read. */
const UNREADABLE_QUERY = '[redacted]';

/** The query keys of a contacts search URL whose value is personal data. */
const PERSONAL_KEYS = ['q', 'cursor'];

/**
 * Whether a raw query key names personal data: it decodes (`+` as space,
 * percent escapes) to `q` or `cursor`, in any case, or to a bracket form of
 * either (`q[...]`, `cursor[...]`). Throws a URIError on a malformed escape.
 */
function isPersonalKey(rawKey: string): boolean {
  const key = decodeURIComponent(rawKey.replace(/\+/g, ' ')).toLowerCase();
  return PERSONAL_KEYS.some((k) => key === k || key.startsWith(`${k}[`));
}

/**
 * The query with the value of every search-term or cursor pair replaced by
 * `[redacted]`. Every other byte (other pairs, their encoding and order) is
 * kept as it was; a key that cannot be decoded redacts the whole query.
 */
function redactSearchQuery(query: string): string {
  const pairs = query.split('&');
  try {
    return pairs
      .map((pair) => {
        const eq = pair.indexOf('=');
        if (eq < 0 || eq === pair.length - 1) return pair;
        return isPersonalKey(pair.slice(0, eq))
          ? `${pair.slice(0, eq + 1)}[redacted]`
          : pair;
      })
      .join('&');
  } catch {
    return UNREADABLE_QUERY;
  }
}

/** The request URL with every credential segment replaced by `[redacted]`. */
export function redactSensitivePath(url: string): string {
  return TOKEN_IN_PATH.reduce(
    (out, [pattern, replacement]) => out.replace(pattern, replacement),
    url,
  ).replace(
    CONTACTS_SEARCH_URL,
    (_match, route: string, query: string) => route + redactSearchQuery(query),
  );
}
