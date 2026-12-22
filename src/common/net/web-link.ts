import { isURL } from 'class-validator';

/**
 * The web address a person meant, from what they typed in a link field.
 *
 * People write `www.example.com`, `example.com/shop`, `HTTPS://Example.com`,
 * `https//example.com`, or paste `<https://example.com>` from an email. All
 * of these mean one web address, and refusing them for a missing `https://`
 * blocked a customer's Pins (2026-12-22). So the scheme is added or repaired,
 * and only something that is not a web address at all is refused.
 *
 * What it does, in order:
 * - trims it, and drops a wrapping `<…>` or quotes, and a sentence's
 *   trailing `.` or `,` after a bare host (`example.com.`) — never from a
 *   path or query, where `?q=hi!` or `/page.` is part of the address;
 * - repairs a mistyped scheme: `https//`, `https:/`, `https:`, `HTTP://`;
 * - gives `//example.com` and a bare `example.com` the `https://` scheme;
 * - refuses any other scheme (`mailto:`, `javascript:`, `ftp:`);
 * - checks the result with class-validator's `isURL`: http(s) only, a
 *   top-level domain in its shape, no spaces, and no `user@` part —
 *   `www.google.com@evil.com` goes to evil.com, so it is refused.
 *   `localhost` and a word with no dot fail.
 *
 * Returns the address (the person's own text with the scheme put right, so a
 * path or query is never rewritten), or `null` when it is no web address.
 * Empty input is `null` too: callers decide whether a link was required.
 *
 * Hand-rolled only in the scheme repair. `normalize-url` would also rewrite
 * the address (it strips `www.`, sorts the query, drops a trailing slash)
 * and is ESM-only, which this Jest setup cannot load. The validation itself
 * is class-validator's, which Nest already ships.
 */
export function normalizeWebLink(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;

  let link = raw.trim();
  // A link pasted from an email or a chat: `<https://…>` or "https://…".
  link = link
    .replace(/^<(.*)>$/s, '$1')
    .replace(/^(["'])(.*)\1$/s, '$2')
    .trim();
  // The end of a sentence is not part of the address — but only after a
  // bare host. Past a `/`, `?` or `#` a trailing `!`, `?` or `.` can be the
  // address itself, and rewriting it would send people somewhere else.
  if (!/[/?#]/.test(link.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''))) {
    link = link.replace(/[.,]+$/, '');
  }
  if (!link) return null;

  // `https//x`, `https:/x`, `https:x`, `HTTP://x`: the scheme the person
  // meant. The lookahead keeps `httpbin.org` and `https.example.com` out.
  const typedScheme = /^(https?)(?::\/{0,3}|\/{2,3})(?=[^/\s])/i;
  if (typedScheme.test(link)) {
    link = link.replace(
      typedScheme,
      (_, scheme: string) => `${scheme.toLowerCase()}://`,
    );
  } else if (link.startsWith('//')) {
    link = `https:${link}`;
  } else {
    // Another scheme (`mailto:`, `javascript:`) is no web address. A host
    // with a port (`example.com:8080`) looks like one, but its "scheme"
    // has a dot in it.
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(link);
    if (scheme && !scheme[1].includes('.')) return null;
    link = `https://${link}`;
  }

  const isWebAddress = isURL(link, {
    protocols: ['http', 'https'],
    require_protocol: true,
    require_valid_protocol: true,
    require_tld: true,
    allow_underscores: false,
    disallow_auth: true,
  });
  return isWebAddress ? link : null;
}
