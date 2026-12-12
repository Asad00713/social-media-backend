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
import { countLength, isAiPlatform, limitsFor } from './platform-limits';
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
/** Where a sentence ends: its punctuation, then a space or the end. */
const SENTENCE_END = /[.!?…]+["'”’)\]]*(?=\s|$)|\n/g;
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
  const line = title.replace(/\s+/g, ' ').trim();
  if (countLength(platform, line) <= cap)
    return { title: line, trimmed: false };
  const words = line.split(' ');
  let out = '';
  for (const word of words) {
    const next = out ? `${out} ${word}` : word;
    if (countLength(platform, next) > cap) break;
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
    const tags = keepFirst(text, HASHTAG, limits.hashtags);
    if (tags.removed > 0) {
      text = tags.text;
      issues.push({
        code: 'hashtags_removed',
        count: tags.removed,
        limit: limits.hashtags,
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

  const words = body.split(/(\s+)/);
  let kept = '';
  for (let i = 0; i < words.length; i += 2) {
    const next = kept + (i > 0 ? words[i - 1] : '') + words[i];
    const cut = `${next.replace(/[\s,;:–—-]+$/, '')}…`;
    if (!fits(cut)) break;
    kept = next;
  }
  const byWord = kept ? `${kept.replace(/[\s,;:–—-]+$/, '')}…` : '';
  const best =
    countLength(platform, byWord) > countLength(platform, bestSentence)
      ? byWord
      : bestSentence;
  return join(best);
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
