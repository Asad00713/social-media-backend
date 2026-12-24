/**
 * The pure text rules of inline writing suggestions: when a request is not
 * worth a model call, and how a raw model reply becomes ghost text that can
 * be appended at the cursor as is.
 *
 * Hand-rolled: these rules are specific to this feature's contract (what the
 * frontend appends at the cursor), not a general text problem a package
 * solves.
 */

/** Fewer non-space characters than this before the cursor: no suggestion. */
export const MIN_TYPED_NON_SPACE = 3;
/** The longest suggestion returned, in characters. */
export const MAX_COMPLETION_CHARS = 120;
/** The shortest echoed tail stripped from the start of a reply. */
const MIN_ECHO_CHARS = 2;

/**
 * True when the request is answered with '' before anything is read: too
 * little typed to go on, or the cursor sits before a letter (the user is
 * editing inside a word, where a suggestion would split it).
 */
export function shouldSkipInput(text: string, after?: string): boolean {
  if (text.replace(/\s/g, '').length < MIN_TYPED_NON_SPACE) return true;
  if (after && /^\p{L}/u.test(after)) return true;
  return false;
}

/**
 * The model's reply as text to append at the cursor, or '' when nothing
 * usable is left. In order: one line; wrapping quotes and a leading ellipsis
 * dropped; the typed tail removed if the model repeated it; one space between
 * a finished word and a new one, never two; the first sentence only; at most
 * {@link MAX_COMPLETION_CHARS}, cut at a word boundary.
 */
export function cleanCompletion(typed: string, raw: string): string {
  let out = firstLine(raw);
  out = unwrapQuotes(out);
  out = out.replace(/^(\s*)(?:\.\.\.|…)\s*/, '$1');
  out = stripEchoedTail(typed, out);
  if (out.trim() === '') return '';
  out = joinSpacing(typed, out);
  out = firstSentence(out);
  out = capLength(out).trimEnd();
  return out.trim() === '' ? '' : out;
}

function firstLine(raw: string): string {
  const text = raw.replace(/\r/g, '').replace(/^\n+/, '');
  const nl = text.indexOf('\n');
  return nl === -1 ? text : text.slice(0, nl);
}

/** `"rest of it"` -> `rest of it`; a lone apostrophe (`'s great`) stays. */
function unwrapQuotes(text: string): string {
  const lead = /^\s*/.exec(text)?.[0] ?? '';
  const body = text.slice(lead.length).trimEnd();
  const m = /^(["'`“‘«])([\s\S]*)(["'`”’»])$/.exec(body);
  return m ? lead + m[2] : text;
}

/**
 * Drops the start of the reply when it repeats the end of what was typed
 * (`Hi th` + `there` -> `ere`). The repeated part must begin a word in the
 * typed text, so a reply that merely starts with the same letters as the end
 * of a word (`Hello` + `lo there`) is kept.
 */
function stripEchoedTail(typed: string, completion: string): string {
  const body = completion.trimStart();
  const max = Math.min(typed.length, body.length);
  for (let k = max; k >= MIN_ECHO_CHARS; k--) {
    const tail = typed.slice(typed.length - k);
    if (tail.trim() === '') continue;
    if (tail.toLowerCase() !== body.slice(0, k).toLowerCase()) continue;
    const before = typed.slice(0, typed.length - k);
    if (before !== '' && !/\s$/.test(before)) continue;
    return body.slice(k);
  }
  return completion;
}

/**
 * The model starts its reply with a space when a new word begins and without
 * one when it finishes the word at the cursor. This keeps that, normalises it
 * to a single space, drops it after typed whitespace, and adds one after
 * punctuation the model ran a word into (`Hello,` + `how` -> ` how`).
 */
function joinSpacing(typed: string, completion: string): string {
  if (typed === '' || /\s$/.test(typed)) return completion.trimStart();
  if (/^\s/.test(completion)) return ' ' + completion.trimStart();
  const last = typed[typed.length - 1];
  if (/[.,!?;:…)\]]/.test(last) && /^[\p{L}\p{N}]/u.test(completion)) {
    return ' ' + completion;
  }
  return completion;
}

/** Up to and including the first sentence end that more text follows. */
function firstSentence(text: string): string {
  const m = /^(.*?[.!?۔؟])\s+\S/su.exec(text);
  return m ? m[1] : text;
}

function capLength(text: string): string {
  if (text.length <= MAX_COMPLETION_CHARS) return text;
  const cut = text.slice(0, MAX_COMPLETION_CHARS);
  const space = cut.lastIndexOf(' ');
  return space > 0 ? cut.slice(0, space) : cut;
}
