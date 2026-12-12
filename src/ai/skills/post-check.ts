/**
 * The deterministic check every AI-written channel passes before it reaches
 * a caption. The prompt ASKS for plain text inside the platform's limits;
 * this makes it so, and says what it changed so the UI can tell the person.
 *
 * Hand-rolled because it is our own publishing rules (the limits table in
 * platform-limits.ts); the counting and the Markdown stripping are the
 * shared `textLength` and `toPlainText`.
 */

import { toPlainText } from '../lib/plain-text';
import {
  countLength,
  isAiPlatform,
  limitsFor,
  titleLength,
} from './platform-limits';
import type { CaptionSurface } from './skill-types';

export const WRITE_ISSUE_CODES = [
  'trimmed',
  'hashtags_removed',
  'links_removed',
  'chars_stripped',
  'markdown_removed',
] as const;
export type WriteIssueCode = (typeof WRITE_ISSUE_CODES)[number];

export interface WriteIssue {
  code: WriteIssueCode;
  /** How many were removed (hashtags, links, characters). */
  count?: number;
  /** The cap that applied (hashtags allowed, characters allowed). */
  limit?: number;
}

export interface ChannelCheckInput {
  platform: string;
  surface?: CaptionSurface;
  /** The body cap, in the platform's own count. */
  cap: number;
  text: string;
  title?: string;
}

export interface ChannelCheck {
  text: string;
  title?: string;
  issues: WriteIssue[];
  /** The body's length as the platform counts it. */
  length: number;
  /** Still over the cap: the caller repairs, then trims. */
  isOverCap: boolean;
}

/**
 * A hashtag: `#` then a word with at least one letter, not glued to a word,
 * a URL path or an HTML entity (so `page#section` and `#1` are not tags).
 */
const HASHTAG = /(?<![\p{L}\p{N}_&#/])#[\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*/gu;
const URL = /https?:\/\/[^\s<>]+/g;
/** A line made only of hashtags: the tag block at the end of a post. */
const TAG_LINE = /^[ \t]*(?:#[\p{L}\p{N}_]+[ \t]*)+$/u;
/**
 * Where a sentence ends: Latin punctuation followed by a space or the end;
 * the CJK, Arabic and Urdu full stops (which take no space after them); a
 * line break.
 */
const SENTENCE_END = /[.!?…]+["'”’)\]]*(?=\s|$)|[。！？۔؟]+["'”’」』)\]]*|\n/g;
/**
 * The hashtag run that ends a post: hashtags (each after a space or at the
 * start) with only whitespace between them and after them. Only these are
 * ever deleted; a hashtag inside a sentence is part of the sentence.
 */
const TRAILING_TAGS = /(?:\s*(?<!\S)#[\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)+\s*$/u;
const URL_START = /^https?:\/\//;
const URL_AT_END = /https?:\/\/\S+$/;
const URL_SPLIT = /(https?:\/\/[^\s<>]+)/;
/** What a word-boundary cut may shed before its ellipsis. */
const CUT_TAIL = /[\s,;:–—-]+$/;
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' });
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/**
 * A sentence cut that keeps less than this share of the room loses too much;
 * the cut then falls back to the last whole word.
 */
const MIN_SENTENCE_SHARE = 0.5;

/** Tidy the gaps a removal leaves behind. */
function tidy(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Remove the matches of `pattern` past the first `keep`, from the end. */
function keepFirst(
  text: string,
  pattern: RegExp,
  keep: number,
): { text: string; removed: number } {
  const matches = [...text.matchAll(pattern)];
  if (matches.length <= keep) return { text, removed: 0 };
  let out = text;
  for (const m of matches.slice(keep).reverse()) {
    const start = m.index;
    out = out.slice(0, start) + out.slice(start + m[0].length);
  }
  return { text: tidy(out), removed: matches.length - keep };
}

/**
 * Over a hard cap, hashtags are removed from the END of the trailing tag run,
 * as many as the cap needs and no more. A hashtag inside a sentence is never
 * touched, even when that leaves the post over the cap.
 */
function capTrailingHashtags(
  text: string,
  cap: number,
): { text: string; removed: number } {
  const total = [...text.matchAll(HASHTAG)].length;
  if (total <= cap) return { text, removed: 0 };
  const run = TRAILING_TAGS.exec(text);
  if (!run) return { text, removed: 0 };
  const head = text.slice(0, run.index);
  const tags = [...run[0].matchAll(HASHTAG)];
  const remove = Math.min(total - cap, tags.length);
  const kept = keepFirst(run[0], HASHTAG, tags.length - remove).text;
  // Keep the run's own separator (a blank line before a tag block).
  const lead = /^\s*/.exec(run[0])?.[0] ?? '';
  return { text: tidy(kept ? `${head}${lead}${kept}` : head), removed: remove };
}

function stripChars(
  text: string,
  chars: readonly string[],
): { text: string; removed: number } {
  let removed = 0;
  let out = '';
  for (const ch of text) {
    if (chars.includes(ch)) removed += 1;
    else out += ch;
  }
  return { text: removed ? out : text, removed };
}

/** A title is one line, cut at the last whole word that fits. */
function capTitle(
  platform: string,
  title: string,
  cap: number,
): { title: string; trimmed: boolean } {
  // Titles count code points on every platform that has one (YouTube's
  // publisher; Pinterest's own count is code points too).
  void platform;
  const line = title.replace(/\s+/g, ' ').trim();
  if (titleLength(line) <= cap) return { title: line, trimmed: false };
  const words = line.split(' ');
  let out = '';
  for (const word of words) {
    const next = out ? `${out} ${word}` : word;
    if (titleLength(next) > cap) break;
    out = next;
  }
  return { title: out || [...line].slice(0, cap).join(''), trimmed: true };
}

export function checkChannel(input: ChannelCheckInput): ChannelCheck {
  const { platform, cap } = input;
  const limits = isAiPlatform(platform)
    ? limitsFor(platform, input.surface)
    : undefined;
  const issues: WriteIssue[] = [];

  let text = toPlainText(input.text).trim();
  let title = input.title === undefined ? undefined : toPlainText(input.title);
  if (text !== input.text.trim() || title !== input.title) {
    issues.push({ code: 'markdown_removed' });
  }

  if (limits?.forbiddenChars?.length) {
    const body = stripChars(text, limits.forbiddenChars);
    const head = title
      ? stripChars(title, limits.forbiddenChars)
      : { text: title, removed: 0 };
    const removed = body.removed + head.removed;
    if (removed > 0) {
      text = tidy(body.text);
      title = head.text;
      issues.push({ code: 'chars_stripped', count: removed });
    }
  }

  if (limits) {
    // Only a cap the platform enforces deletes anything; the other caps are
    // style norms the prompt carries.
    const tags =
      limits.hardHashtags === undefined
        ? { text, removed: 0 }
        : capTrailingHashtags(text, limits.hardHashtags);
    if (tags.removed > 0) {
      text = tags.text;
      issues.push({
        code: 'hashtags_removed',
        count: tags.removed,
        limit: limits.hardHashtags,
      });
    }
    if (limits.links !== undefined) {
      const links = keepFirst(text, URL, limits.links);
      if (links.removed > 0) {
        text = links.text;
        issues.push({
          code: 'links_removed',
          count: links.removed,
          limit: limits.links,
        });
      }
    }
  }

  if (title !== undefined && limits?.title) {
    const capped = capTitle(platform, title, limits.title);
    title = capped.title;
    if (capped.trimmed) issues.push({ code: 'trimmed', limit: limits.title });
  }

  const length = countLength(platform, text);
  return { text, title, issues, length, isOverCap: length > cap };
}

/** The trailing lines that hold only hashtags, split from the body. */
function splitTagBlock(text: string): { body: string; tags: string } {
  const lines = text.trimEnd().split('\n');
  let i = lines.length;
  while (i > 0 && TAG_LINE.test(lines[i - 1])) i -= 1;
  if (i === lines.length || i === 0) return { body: text.trimEnd(), tags: '' };
  return {
    body: lines.slice(0, i).join('\n').trimEnd(),
    tags: lines.slice(i).join('\n').trim(),
  };
}

/**
 * The text cut to fit `cap`, as the platform counts it.
 *
 * The tag block at the end is kept whole and the body is cut before it. The
 * body is cut at a sentence end; when that would keep too little, at the last
 * whole word, with an ellipsis. A cut never falls inside a word, so never
 * inside a URL: a URL that does not fit goes whole.
 */
export function trimToFit(platform: string, text: string, cap: number): string {
  if (countLength(platform, text) <= cap) return text;
  const split = splitTagBlock(text);
  const { body } = split;
  let { tags } = split;
  if (tags && countLength(platform, tags) > cap) tags = '';
  const join = (b: string) => (tags ? (b ? `${b}\n\n${tags}` : tags) : b);
  const fits = (b: string) => countLength(platform, join(b)) <= cap;
  if (fits(body)) return join(body);

  const room = cap - (tags ? countLength(platform, `\n\n${tags}`) : 0);
  let bestSentence = '';
  for (const m of body.matchAll(SENTENCE_END)) {
    const candidate = body.slice(0, m.index + m[0].length).trimEnd();
    if (fits(candidate)) bestSentence = candidate;
    else break;
  }
  if (
    bestSentence &&
    countLength(platform, bestSentence) >= room * MIN_SENTENCE_SHARE
  ) {
    return join(bestSentence);
  }

  const byWord = cutAtWord(body, fits);
  const best =
    countLength(platform, byWord) > countLength(platform, bestSentence)
      ? byWord
      : bestSentence;
  return join(best);
}

interface Unit {
  text: string;
  isUrl: boolean;
  isSpace: boolean;
}

/**
 * The body as cuttable units: whitespace, whole URLs, and words as
 * `Intl.Segmenter` finds them, so a language written without spaces
 * (Japanese, Chinese, Thai) still has places to cut.
 */
function unitsOf(body: string): Unit[] {
  const units: Unit[] = [];
  for (const part of body.split(/(\s+)/)) {
    if (!part) continue;
    if (/^\s+$/.test(part)) {
      units.push({ text: part, isUrl: false, isSpace: true });
      continue;
    }
    for (const piece of part.split(URL_SPLIT)) {
      if (!piece) continue;
      if (URL_START.test(piece)) {
        units.push({ text: piece, isUrl: true, isSpace: false });
        continue;
      }
      for (const { segment } of WORDS.segment(piece)) {
        units.push({ text: segment, isUrl: false, isSpace: false });
      }
    }
  }
  return units;
}

/**
 * The kept text with its ellipsis. The tail a cut leaves (a comma, a dash)
 * goes first, but never a URL's own last character; after a URL the
 * ellipsis is spaced off so it does not become part of the link.
 */
function withEllipsis(kept: Unit[]): string {
  const units = [...kept];
  while (units.length && units[units.length - 1].isSpace) units.pop();
  if (!units.length) return '';
  const last = units[units.length - 1];
  const text = units.map((u) => u.text).join('');
  if (last.isUrl) return `${text} …`;
  const shed = text.replace(CUT_TAIL, '');
  return URL_AT_END.test(shed) ? `${shed} …` : `${shed}…`;
}

/**
 * The longest run of whole units that fits with its ellipsis. When not even
 * the first word fits (one giant token), that word is cut by graphemes
 * instead of returning nothing. A URL is never cut.
 */
function cutAtWord(body: string, fits: (b: string) => boolean): string {
  const kept: Unit[] = [];
  for (const unit of unitsOf(body)) {
    if (fits(withEllipsis([...kept, unit]))) {
      kept.push(unit);
      continue;
    }
    const hasContent = kept.some((u) => !u.isSpace);
    if (!hasContent && !unit.isUrl && !unit.isSpace) {
      let part = '';
      for (const { segment } of GRAPHEMES.segment(unit.text)) {
        const next = part + segment;
        if (!fits(withEllipsis([{ text: next, isUrl: false, isSpace: false }])))
          break;
        part = next;
      }
      if (part) kept.push({ text: part, isUrl: false, isSpace: false });
    }
    break;
  }
  return withEllipsis(kept);
}

/**
 * `adapted` with every hashtag of `original` that it lost put back, at the
 * end: a rewrite for another platform must not drop the person's own tags.
 * Real caps then apply as usual (from the end of the trailing run).
 */
export function restoreHashtags(original: string, adapted: string): string {
  const have = new Set(
    [...adapted.matchAll(HASHTAG)].map((m) => m[0].toLowerCase()),
  );
  const lost: string[] = [];
  for (const [tag] of original.matchAll(HASHTAG)) {
    const key = tag.toLowerCase();
    if (!have.has(key)) {
      have.add(key);
      lost.push(tag);
    }
  }
  if (!lost.length) return adapted;
  const text = adapted.trimEnd();
  const sep = TRAILING_TAGS.test(text) ? ' ' : '\n\n';
  return `${text}${sep}${lost.join(' ')}`;
}

/**
 * Nothing worth publishing: empty, or only hashtags and punctuation (a trim
 * that kept the tag block and lost the body). Such a channel has failed.
 */
export function isEmptyBody(text: string): boolean {
  return !/[\p{L}\p{N}]/u.test(text.replace(HASHTAG, ''));
}

/** Two lists of issues as one: the same code is counted once, summed. */
export function mergeIssues(...lists: WriteIssue[][]): WriteIssue[] {
  const out: WriteIssue[] = [];
  for (const issue of lists.flat()) {
    // A count sums; a bare cap (a title trimmed to 100 and a body trimmed to
    // 280) stays its own entry.
    const same = out.find(
      (i) =>
        i.code === issue.code &&
        (issue.count !== undefined || i.limit === issue.limit),
    );
    if (!same) out.push({ ...issue });
    else if (issue.count !== undefined) {
      same.count = (same.count ?? 0) + issue.count;
      if (issue.limit !== undefined) same.limit = issue.limit;
    }
  }
  return out;
}
