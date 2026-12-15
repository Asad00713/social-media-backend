// The §6.1 "Ready for review" checklist. A port of the frontend's
// `lib/rules-checklist.ts`: same rows, order, states and subs (copy verbatim,
// `’` included). The shared golden table (`whatsapp-template-rules.golden.json`)
// pins `[id, state, sub]` per case, so change a row on both sides together.
//
// Parity notes (what the table alone does not pin down):
// - `body.density`: words are the whitespace tokens left after each `{{…}}` is
//   replaced by a space, keeping only tokens with a letter or digit (a lone ","
//   is not a word). The variable count is the number of DISTINCT keys.
//   A count of 1 reads "1 variable" / "1 word".
// - `body.edges`, `body.adjacent` and `body.density` run on the body, then each
//   card body; the row's sub (and the issue's path) names the first that fails.
// - The opt-out check reads the footer, the body and every quick reply,
//   card quick replies included.

import type { Readiness } from '../types/readiness';
import type {
  CardSpec,
  MediaRef,
  TemplateSpec,
  TemplateType,
} from '../types/template-spec.types';
import {
  CARDS,
  MEDIA,
  NAME_LOCK_DAYS,
  OTP,
  type MediaFormat,
} from '../whatsapp-template-limits';
import { bodyHash, findPromotionalPhrasesIn } from './category-hint';
import {
  slotId,
  slotTextPath,
  tokensIn,
  VAR_TOKEN,
  varSlots,
} from './rule-variables';
import { FIELD_MESSAGE, isValidApp } from './whatsapp-template-rules-fields';

export type CheckState = 'ok' | 'bad' | 'todo' | 'warn';

/** The §6.1 rows, in row order; when the header is media, `header.sample` is the first row. */
export const CHECKLIST_RULE_IDS = [
  'name.free',
  'header.sample',
  'samples.all',
  'body.edges',
  'body.adjacent',
  'body.density',
  'marketing.optout',
  'ready.catalog',
  'ready.flow',
  'ready.calling',
  'body.text',
  'utility.reads',
  'cards.min',
  'cards.media',
  'cards.same',
  'otp.apps',
  'otp.expiry',
  'otp.terms',
] as const;

export type ChecklistRuleId = (typeof CHECKLIST_RULE_IDS)[number];

/** The §5.6.1 name states (BE-1's name check). */
export type NameState = 'available' | 'taken' | 'locked' | 'invalid';

export interface RuleContext {
  name: NameState | 'checking';
  /** Add language, edit and fix: the name is not the person's to change, so `name.free` is `ok`. */
  isNameFixed?: boolean;
  nameHint?: string | null;
  readiness: Readiness | null;
  mode: 'draft' | 'edit' | 'fix';
  hasSubmitAttempt: boolean;
  /** The last picked header file was refused (the builder's own state; the server passes false). */
  headerRefused: boolean;
  categoryHint: { matches: string[]; isDismissed: boolean };
}

export interface ChecklistRow {
  id: ChecklistRuleId;
  state: CheckState;
  label: string;
  sub: string | null;
  /** Spec-relative path of what the row is about; the server's issue path. Not part of the golden table. */
  path: string;
}

// ---- Copy (verbatim from the frontend) ----

/** `body.edges` in fix mode: the row points at Meta's reason, shown under the body. */
const FIX_EDGES_SUB = 'Meta’s reason for the rejection.';

const LABEL = {
  nameFree: 'Name is free',
  samples: 'Every variable has a sample',
  edges: 'No variable at the start or the end',
  adjacent: 'No two variables side by side',
  density: 'Enough words around the variables',
  optoutOk: 'Opt-out line in the footer',
  optoutWarn: 'No opt-out line yet',
  catalog: 'A catalogue is connected',
  flow: 'A published Flow is chosen',
  callingUnknown: 'We couldn’t check Calling.',
  bodyText: 'Body has text',
  utility: 'Reads as a utility message',
  cardsMin: 'At least 2 cards',
  cardsMedia: 'Every card has media',
  cardsSame: 'Cards have the same parts',
  otpApps: 'Android app added for one-tap',
  otpExpiry: 'Expiry set',
  otpTerms: 'Zero-tap terms accepted',
} as const;

const SUB = {
  checking: 'Checking…',
  optoutOk: 'Recommended for marketing.',
  optoutWarn: 'Add “Reply STOP to opt out” to the footer.',
  utilityWarn: 'Promotional words found.',
  catalogMissing: 'Connect one in Commerce Manager.',
  noFlows: 'No published Flows in this account yet.',
} as const;

/** The frontend's `MEDIA_COPY[format].refusedHint`. */
export const REFUSED_HINT: Record<MediaFormat, string> = {
  IMAGE: 'Pick a JPG or PNG under 5 MB.',
  VIDEO: 'Pick an MP4 or 3GPP under 16 MB.',
  DOCUMENT: 'Pick a PDF under 100 MB.',
};

// ---- Checks ----

const WORD_CHAR = /[\p{L}\p{N}]/u;
const ADJACENT = /\}\}\s*\{\{/;
const OPT_OUT = /\b(stop|unsubscribe|opt[\s-]?out)\b/i;
const WORDS_PER_VARIABLE = 3;

/** Types whose body (and card bodies) get the edges, adjacent and density rows. */
const BODY_RULE_TYPES: readonly TemplateType[] = [
  'DEFAULT',
  'FLOW',
  'CALL_PERMISSION',
  'CAROUSEL',
];
const BODY_TEXT_TYPES: readonly TemplateType[] = [
  'CATALOG',
  'FLOW',
  'CALL_PERMISSION',
  'CAROUSEL',
];
const OPTOUT_TYPES: readonly TemplateType[] = ['DEFAULT', 'CAROUSEL'];
const UTILITY_TYPES: readonly TemplateType[] = [
  'DEFAULT',
  'FLOW',
  'CALL_PERMISSION',
];

const tokenLabel = (key: string) => `{{${key}}}`;
/** "1 word" / "2 words". */
export const plural = (n: number, word: string) =>
  n === 1 ? word : `${word}s`;

/** "{{1}}", "{{1}} and {{2}}", "{{1}}, {{2}} and {{3}}". */
export function listJoin(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The variable that sits at each edge with no letter or digit beyond it; null for a side that is fine. */
export function variableEdges(text: string): {
  start: string | null;
  end: string | null;
} {
  const trimmed = text.trim();
  const tokens = [...trimmed.matchAll(VAR_TOKEN)];
  if (tokens.length === 0) return { start: null, end: null };
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  const before = trimmed.slice(0, first.index ?? 0);
  const after = trimmed.slice((last.index ?? 0) + last[0].length);
  return {
    start: WORD_CHAR.test(before) ? null : tokenLabel(first[1]),
    end: WORD_CHAR.test(after) ? null : tokenLabel(last[1]),
  };
}

/** The first two variables with only whitespace between them, as `{{a}}` and `{{b}}`. */
export function adjacentVariables(text: string): [string, string] | null {
  const tokens = [...text.matchAll(VAR_TOKEN)].map((m) => ({
    key: m[1],
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }));
  const gap = ADJACENT.exec(text); // not `/g`, so `exec` keeps no state between calls
  if (!gap) return null;
  const closeAt = gap.index + 2;
  const openAt = gap.index + gap[0].length - 2;
  const a = tokens.filter((t) => t.end <= closeAt).at(-1);
  const b = tokens.find((t) => t.start >= openAt);
  // A stray `}}` or `{{` outside a variable still matches; `body.braces` names that one.
  return [tokenLabel(a?.key ?? '…'), tokenLabel(b?.key ?? '…')];
}

/** How many words short of 3 per distinct variable `text` is; null when it has enough (or no variables). */
export function densityShortfall(
  text: string,
): { n: number; k: number } | null {
  const n = tokensIn(text).length;
  if (n === 0) return null;
  const words = text
    .replace(VAR_TOKEN, ' ')
    .split(/\s+/)
    .filter((token) => WORD_CHAR.test(token)).length;
  const k = WORDS_PER_VARIABLE * n - words;
  return k > 0 ? { n, k } : null;
}

/** The body, then each card's text, with their paths: the texts the edges, adjacent and density rows read. */
function ruleTexts(spec: TemplateSpec): { text: string; path: string }[] {
  const cards = (spec.carousel?.cards ?? []).flatMap((card, i) =>
    card.body
      ? [{ text: card.body.text, path: `carousel.cards.${i}.body.text` }]
      : [],
  );
  return [{ text: spec.body.text, path: 'body.text' }, ...cards];
}

/** The first rule text `check` finds something in, with its finding. */
function firstFailing<T>(
  spec: TemplateSpec,
  check: (text: string) => T | null,
): { found: T; path: string } | null {
  for (const { text, path } of ruleTexts(spec)) {
    const found = check(text);
    if (found !== null) return { found, path };
  }
  return null;
}

function passesMedia(ref: MediaRef, format: MediaFormat): boolean {
  if (ref.source === 'meta') return true; // Meta already holds it
  const rule = MEDIA[format];
  return (
    (rule.mimeTypes as readonly string[]).includes(ref.mimeType) &&
    ref.sizeBytes <= rule.maxBytes
  );
}

/**
 * The variables with no sample, in slot order: `{{k}}` and where to point at.
 * A slot with a `variables` entry points at its sample (`variables.{i}.sample`);
 * one without an entry has no sample and points at the text that holds it.
 */
function missingSamples(spec: TemplateSpec): { label: string; path: string }[] {
  // The last entry for a slot wins, as in the frontend's `new Map(...)`.
  const entries = new Map<string, number>();
  spec.variables.forEach((v, i) => entries.set(slotId(v), i));
  return varSlots(spec).flatMap((slot) => {
    const index = entries.get(slotId(slot));
    const sample = index === undefined ? '' : spec.variables[index].sample;
    if ((sample ?? '').trim() !== '') return [];
    return [
      {
        label: tokenLabel(slot.key),
        path:
          index === undefined
            ? slotTextPath(slot)
            : `variables.${index}.sample`,
      },
    ];
  });
}

/** §6.3, computed from the spec alone. */
export function categoryHintOf(
  spec: TemplateSpec,
): RuleContext['categoryHint'] {
  const dismissedFor = spec.categoryHintDismissedFor;
  const isDismissed =
    dismissedFor !== null && dismissedFor === bodyHash(spec.body.text);
  if (spec.category !== 'UTILITY') return { matches: [], isDismissed };
  const header = spec.header?.format === 'TEXT' ? spec.header.text : '';
  return {
    matches: findPromotionalPhrasesIn([header, spec.body.text]),
    isDismissed,
  };
}

/** What must match across cards: the media format, whether there is text, and the button types in order. */
const shape = (card: CardSpec) =>
  [
    card.header.format,
    card.body !== null,
    ...card.buttons.map((b) => b.type),
  ].join('|');

/** The 1-based number of the first card whose parts differ from card 1's; null when they all match. */
export function cardsDiffer(spec: TemplateSpec): number | null {
  const cards = spec.carousel?.cards;
  if (!cards || cards.length < 2) return null;
  const first = shape(cards[0]);
  const at = cards.findIndex((card) => shape(card) !== first);
  return at === -1 ? null : at + 1;
}

// ---- §6.1 rows ----

type RowBody = Omit<ChecklistRow, 'id' | 'path'> & { path?: string };

const ok = (label: string, sub: string | null = null): RowBody => ({
  state: 'ok',
  label,
  sub,
});
const bad = (label: string, sub: string | null = null): RowBody => ({
  state: 'bad',
  label,
  sub,
});
const todo = (label: string, sub: string | null = null): RowBody => ({
  state: 'todo',
  label,
  sub,
});
const warn = (label: string, sub: string | null = null): RowBody => ({
  state: 'warn',
  label,
  sub,
});
const pointAt = (row: RowBody, path: string): RowBody => ({ ...row, path });

function nameRow(name: string, ctx: RuleContext): RowBody {
  if (ctx.isNameFixed || ctx.mode !== 'draft') return ok(LABEL.nameFree);
  switch (ctx.name) {
    case 'available':
      return ok(LABEL.nameFree);
    case 'checking':
      return todo(LABEL.nameFree, SUB.checking);
    case 'taken':
      return bad(
        LABEL.nameFree,
        ctx.nameHint ?? `${name} already exists. Add a language to it instead.`,
      );
    case 'locked':
      return bad(
        LABEL.nameFree,
        ctx.nameHint ??
          `${name} was deleted recently. Meta keeps the name locked for ${NAME_LOCK_DAYS} days.`,
      );
    case 'invalid':
      return bad(LABEL.nameFree, ctx.nameHint ?? FIELD_MESSAGE['name.pattern']);
  }
}

function headerSampleRow(spec: TemplateSpec, ctx: RuleContext): RowBody | null {
  const header = spec.header;
  if (
    header === null ||
    header.format === 'TEXT' ||
    header.format === 'LOCATION'
  )
    return null;
  const label = `Header has a sample ${header.format.toLowerCase()}`;
  if (
    ctx.headerRefused ||
    (header.sample && !passesMedia(header.sample, header.format))
  )
    return bad(label, `The file was refused. ${REFUSED_HINT[header.format]}`);
  return header.sample ? ok(label) : todo(label);
}

function samplesRow(spec: TemplateSpec, ctx: RuleContext): RowBody {
  const missing = missingSamples(spec);
  if (missing.length === 0) return ok(LABEL.samples);
  const path = missing[0].path;
  if (!ctx.hasSubmitAttempt)
    return pointAt(todo(LABEL.samples, `${missing.length} left`), path);
  const names = [...new Set(missing.map((m) => m.label))];
  return pointAt(
    bad(
      LABEL.samples,
      `${listJoin(names)} ${names.length === 1 ? 'has' : 'have'} none.`,
    ),
    path,
  );
}

function edgesRow(spec: TemplateSpec, ctx: RuleContext): RowBody {
  const failing = firstFailing(spec, (text) => {
    const edges = variableEdges(text);
    return edges.start !== null || edges.end !== null ? edges : null;
  });
  if (!failing) return ok(LABEL.edges);
  if (ctx.mode === 'fix')
    return pointAt(bad(LABEL.edges, FIX_EDGES_SUB), failing.path);
  const { start, end } = failing.found;
  const sides = [start && `before ${start}`, end && `after ${end}`].filter(
    Boolean,
  );
  return pointAt(
    bad(LABEL.edges, `Add words ${sides.join(' and ')}.`),
    failing.path,
  );
}

function adjacentRow(spec: TemplateSpec): RowBody {
  const failing = firstFailing(spec, adjacentVariables);
  if (!failing) return ok(LABEL.adjacent);
  const [a, b] = failing.found;
  return pointAt(
    bad(LABEL.adjacent, `Put words between ${a} and ${b}.`),
    failing.path,
  );
}

function densityRow(spec: TemplateSpec): RowBody {
  const failing = firstFailing(spec, densityShortfall);
  if (!failing) return ok(LABEL.density);
  const { n, k } = failing.found;
  const words = `${k} more ${plural(k, 'word')}`;
  return pointAt(
    bad(LABEL.density, `About ${words} for ${n} ${plural(n, 'variable')}.`),
    failing.path,
  );
}

function optoutRow(spec: TemplateSpec): RowBody {
  const quickReplies = [
    ...spec.buttons,
    ...(spec.carousel?.cards ?? []).flatMap((card) => card.buttons),
  ].flatMap((b) => (b.type === 'QUICK_REPLY' ? [b.text] : []));
  const texts = [spec.footer?.text ?? '', spec.body.text, ...quickReplies];
  return texts.some((text) => OPT_OUT.test(text))
    ? ok(LABEL.optoutOk, SUB.optoutOk)
    : pointAt(warn(LABEL.optoutWarn, SUB.optoutWarn), 'footer.text');
}

function catalogRow(ctx: RuleContext): RowBody {
  return ctx.readiness?.catalog.state === 'missing'
    ? pointAt(bad(LABEL.catalog, SUB.catalogMissing), 'catalog')
    : ok(LABEL.catalog);
}

function flowRow(spec: TemplateSpec, ctx: RuleContext): RowBody {
  const index = spec.buttons.findIndex((b) => b.type === 'FLOW');
  const button = index === -1 ? undefined : spec.buttons[index];
  const flowId = button?.type === 'FLOW' ? button.flowId : '';
  const path = index === -1 ? 'buttons' : `buttons.${index}.flowId`;
  const flows = ctx.readiness?.flows;
  if (flows?.state === 'none')
    return pointAt(bad(LABEL.flow, SUB.noFlows), path);
  if (flowId === '') return pointAt(todo(LABEL.flow), path);
  if (!flows || flows.state === 'unknown') return ok(LABEL.flow);
  // A Flow that is no longer published has to be chosen again.
  return flows.published.some((f) => f.id === flowId)
    ? ok(LABEL.flow)
    : pointAt(todo(LABEL.flow), path);
}

function callingRow(ctx: RuleContext): RowBody {
  const numbers = ctx.readiness?.calling ?? [];
  const enabled = numbers.find((n) => n.state === 'enabled');
  if (enabled) return ok(`Calling is on for ${enabled.displayPhoneNumber}`);
  if (numbers.every((n) => n.state === 'unknown'))
    return warn(LABEL.callingUnknown);
  const off = numbers.find((n) => n.state === 'disabled') ?? numbers[0];
  return pointAt(
    bad(
      `Calling is on for ${off.displayPhoneNumber}`,
      `Turn on Calling for ${off.displayPhoneNumber} in WhatsApp Manager.`,
    ),
    'callPermission',
  );
}

function utilityRow(ctx: RuleContext): RowBody {
  const { matches, isDismissed } = ctx.categoryHint;
  return matches.length === 0 || isDismissed
    ? ok(LABEL.utility)
    : pointAt(warn(LABEL.utility, SUB.utilityWarn), 'category');
}

/** A refused file is `bad` and wins over a card that has none yet (`todo`), as for the header. */
function cardsMediaRow(spec: TemplateSpec): RowBody {
  const cards = spec.carousel?.cards ?? [];
  const refused = cards.findIndex(
    (card) =>
      card.header.sample &&
      !passesMedia(card.header.sample, card.header.format),
  );
  if (refused !== -1)
    return pointAt(
      bad(
        LABEL.cardsMedia,
        `Card ${refused + 1}’s file was refused. ${REFUSED_HINT[cards[refused].header.format]}`,
      ),
      `carousel.cards.${refused}.header.sample`,
    );
  const none = cards.findIndex((card) => card.header.sample === null);
  return none === -1
    ? ok(LABEL.cardsMedia)
    : pointAt(
        todo(LABEL.cardsMedia, `Card ${none + 1} has none yet.`),
        `carousel.cards.${none}.header.sample`,
      );
}

function cardsSameRow(spec: TemplateSpec): RowBody {
  const card = cardsDiffer(spec);
  return card === null
    ? ok(LABEL.cardsSame)
    : pointAt(
        bad(LABEL.cardsSame, `Card ${card} differs from card 1.`),
        'carousel.cards',
      );
}

/** Ruling 7: the variable rows show only once the template has a variable. */
function hasBodyRules(spec: TemplateSpec): boolean {
  return BODY_RULE_TYPES.includes(spec.type) && varSlots(spec).length > 0;
}

type RowFn = (
  spec: TemplateSpec,
  ctx: RuleContext,
  name: string,
) => RowBody | null;

/** The §6.1 table: when a row applies, and what it says. Each row's default path is its second field. */
const ROWS: { id: ChecklistRuleId; path: string; row: RowFn }[] = [
  { id: 'name.free', path: 'name', row: (_s, ctx, name) => nameRow(name, ctx) },
  {
    id: 'header.sample',
    path: 'header.sample',
    row: (s, ctx) => headerSampleRow(s, ctx),
  },
  {
    id: 'samples.all',
    path: 'variables',
    row: (s, ctx) => (varSlots(s).length > 0 ? samplesRow(s, ctx) : null),
  },
  {
    id: 'body.edges',
    path: 'body.text',
    row: (s, ctx) => (hasBodyRules(s) ? edgesRow(s, ctx) : null),
  },
  {
    id: 'body.adjacent',
    path: 'body.text',
    row: (s) => (hasBodyRules(s) ? adjacentRow(s) : null),
  },
  {
    id: 'body.density',
    path: 'body.text',
    row: (s) => (hasBodyRules(s) ? densityRow(s) : null),
  },
  {
    id: 'marketing.optout',
    path: 'footer.text',
    row: (s) =>
      s.category === 'MARKETING' && OPTOUT_TYPES.includes(s.type)
        ? optoutRow(s)
        : null,
  },
  {
    id: 'ready.catalog',
    path: 'catalog',
    row: (s, ctx) => (s.type === 'CATALOG' ? catalogRow(ctx) : null),
  },
  {
    id: 'ready.flow',
    path: 'buttons',
    row: (s, ctx) => (s.type === 'FLOW' ? flowRow(s, ctx) : null),
  },
  {
    id: 'ready.calling',
    path: 'callPermission',
    row: (s, ctx) => (s.type === 'CALL_PERMISSION' ? callingRow(ctx) : null),
  },
  {
    id: 'body.text',
    path: 'body.text',
    row: (s) =>
      BODY_TEXT_TYPES.includes(s.type)
        ? s.body.text.trim() === ''
          ? todo(LABEL.bodyText)
          : ok(LABEL.bodyText)
        : null,
  },
  {
    id: 'utility.reads',
    path: 'category',
    row: (s, ctx) =>
      s.category === 'UTILITY' && UTILITY_TYPES.includes(s.type)
        ? utilityRow(ctx)
        : null,
  },
  {
    id: 'cards.min',
    path: 'carousel.cards',
    row: (s) =>
      s.type === 'CAROUSEL'
        ? (s.carousel?.cards.length ?? 0) >= CARDS.min
          ? ok(LABEL.cardsMin)
          : todo(LABEL.cardsMin)
        : null,
  },
  {
    id: 'cards.media',
    path: 'carousel.cards',
    row: (s) => (s.type === 'CAROUSEL' ? cardsMediaRow(s) : null),
  },
  {
    id: 'cards.same',
    path: 'carousel.cards',
    row: (s) => (s.type === 'CAROUSEL' ? cardsSameRow(s) : null),
  },
  {
    id: 'otp.apps',
    path: 'otp.supportedApps',
    row: (s) => {
      const otp = s.type === 'OTP' ? s.otp : null;
      if (!otp || otp.deliveryType === 'COPY_CODE') return null;
      return otp.supportedApps.some(isValidApp)
        ? ok(LABEL.otpApps)
        : todo(LABEL.otpApps);
    },
  },
  {
    id: 'otp.expiry',
    path: 'otp.codeExpirationMinutes',
    row: (s) => {
      const minutes = s.type === 'OTP' ? s.otp?.codeExpirationMinutes : null;
      if (minutes === null || minutes === undefined) return null;
      const isSet =
        Number.isInteger(minutes) &&
        minutes >= OTP.expiryMin &&
        minutes <= OTP.expiryMax;
      return isSet ? ok(LABEL.otpExpiry) : todo(LABEL.otpExpiry);
    },
  },
  {
    id: 'otp.terms',
    path: 'otp.zeroTapTermsAccepted',
    row: (s) => {
      const otp = s.type === 'OTP' ? s.otp : null;
      if (otp?.deliveryType !== 'ZERO_TAP') return null;
      return otp.zeroTapTermsAccepted
        ? ok(LABEL.otpTerms)
        : todo(LABEL.otpTerms);
    },
  },
];

/** The §6.1 rows that apply to `spec`, in row order (a media header's `header.sample` first). */
export function checklistRows(
  spec: TemplateSpec,
  ctx: RuleContext,
  name = '',
): ChecklistRow[] {
  const rows: ChecklistRow[] = ROWS.flatMap(({ id, path, row }) => {
    const body = row(spec, ctx, name);
    if (!body) return [];
    const { path: own, ...rest } = body;
    return [{ id, ...rest, path: own ?? path }];
  });
  const header = rows.findIndex((r) => r.id === 'header.sample');
  return header <= 0
    ? rows
    : [rows[header], ...rows.filter((_, i) => i !== header)];
}
