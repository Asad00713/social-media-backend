// A media link a client sends for a template header or card: spec §5.10.
// Meta fetches it, and the inbox timeline renders the stored copy, so it must
// be an https link to a public host (no `javascript:` / `data:` URL, no
// credentials, nothing on a private network).
//
// Address classification is the repo's own `isPrivateAddress` (ipaddr.js):
// loopback, private, link-local, CGNAT, unique-local and the other
// non-routable ranges. Hostnames are not resolved here; Meta fetches them.

import { isIP } from 'net';
import { isPrivateAddress } from '../../common/net/public-fetch';

const FILENAME_MAX = 240;
/** Longest link kept: it is stored in the inbox row's metadata. */
export const MEDIA_LINK_MAX = 2000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** The normalised `href` of a public https link, or null when it isn't one. */
export function publicHttpsHref(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  if (raw.trim().length > MEDIA_LINK_MAX) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  // `localhost.` (a trailing dot is the same name) must not slip past the
  // checks, however many dots are stacked on it.
  const host = url.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost'))
    return null;
  if (isIP(host) !== 0 && isPrivateAddress(host)) return null;
  // The normalised form can be longer than the text typed (percent-encoding).
  if (url.href.length > MEDIA_LINK_MAX) return null;
  return url.href;
}

/** A document filename without path separators or control characters; '' when nothing is left. */
export function safeFilename(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_CHARS, '').replace(/[/\\]/g, '').trim();
  return [...cleaned].slice(0, FILENAME_MAX).join('').trim();
}
