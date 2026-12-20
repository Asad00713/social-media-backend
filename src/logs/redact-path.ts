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
  // ...and so does the contact search: /whatsapp/channels/:id/contacts?q=<digits>
  [
    /(\/whatsapp\/channels\/\d+\/contacts\?(?:[^#\s]*&)?q=)[^&#\s]+/gi,
    '$1[redacted]',
  ],
  // Contacts search and export: ?q= carries a name, email or number.
  [/(\/contacts(?:\/export)?\?(?:[^#\s]*&)?q=)[^&#\s]+/gi, '$1[redacted]'],
];

/** The request URL with every credential segment replaced by `[redacted]`. */
export function redactSensitivePath(url: string): string {
  return TOKEN_IN_PATH.reduce(
    (out, [pattern, replacement]) => out.replace(pattern, replacement),
    url,
  );
}
