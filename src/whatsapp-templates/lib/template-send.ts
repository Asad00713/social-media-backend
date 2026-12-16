// Template send: values + stored Meta components → Meta's send `components`
// and the plain-text message we store (spec §5.10, meta-api §7). Pure, no I/O.
//
// Hand-written: this maps the product's own `TemplateSendValues` contract onto
// Meta's component JSON. It reads the row's STORED components (authoritative),
// never anything the client says about the template's shape.
//
// Reading `components` is case-insensitive (synced rows may be lower-case, §2.2);
// parsing helpers (`upperEnum`, `extractVariables`) come from BE-1's spec module.

import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import type { TemplateHeaderMeta } from '../../inbox/conversations/dto/contract';
import {
  extractVariables,
  parseComponents,
  upperEnum,
} from '../spec/whatsapp-template-spec';
import type {
  TemplateMessageMeta,
  TemplateSendValues,
} from '../types/send-contract';
import type { TemplateSpec, TemplateType } from '../types/template-spec.types';
import { COPY_CODE_MAX, LTO_COPY_CODE_MAX } from '../whatsapp-template-limits';
import { SAVED_PLACE_TEXT_MAX } from '../dto/create-saved-place.dto';
import { publicHttpsHref, safeFilename } from './media-link';
import { toMetaLanguage } from './template-language';

/** The row fields a send reads. */
export type SendableRow = Pick<
  WhatsAppMessageTemplate,
  | 'id'
  | 'name'
  | 'language'
  | 'category'
  | 'parameterFormat'
  | 'components'
  | 'templateType'
  | 'spec'
>;

export interface SendIssue {
  path: string;
  rule: 'value.required' | 'value.format';
  message: string;
}

export type SendSupport = 'ok' | 'mpm' | 'unsupported';

type Obj = Record<string, unknown>;
type MetaComponent = Record<string, unknown>;
type VariableEntry = TemplateSendValues['variables'][number];

/** Meta's limit for the code of an Authentication template. */
const AUTH_CODE_MAX = 15;
/** Longest name or address of a location header; it is stored with the message. */
const LOCATION_TEXT_MAX = SAVED_PLACE_TEXT_MAX;
const COPY_CODE_BUTTON_TEXT = 'Copy code';
const LINK_MESSAGE = 'The file link must be a public https link.';
const DIGITS = /^\d+$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
// Meta refuses a newline, a tab or more than four spaces in a row in a value.
const BAD_WHITESPACE = /[\r\n\t]| {5,}/;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

// ---------------------------------------------------------------- reading

interface Parts {
  header?: Obj;
  body?: Obj;
  footer?: Obj;
  buttons: Obj[];
  carousel?: Obj;
  lto?: Obj;
}

function partsOf(row: SendableRow): Parts {
  const parts: Parts = { buttons: [] };
  const list: unknown = row.components;
  if (!Array.isArray(list)) return parts;
  for (const part of list) {
    if (!isObj(part)) continue;
    switch (upperEnum(part.type)) {
      case 'HEADER':
        parts.header = part;
        break;
      case 'BODY':
        parts.body = part;
        break;
      case 'FOOTER':
        parts.footer = part;
        break;
      case 'BUTTONS':
        parts.buttons = Array.isArray(part.buttons)
          ? part.buttons.filter(isObj)
          : [];
        break;
      case 'CAROUSEL':
        parts.carousel = part;
        break;
      case 'LIMITED_TIME_OFFER':
        parts.lto = part;
        break;
    }
  }
  return parts;
}

function hasExpiration(lto: Obj): boolean {
  const inner = isObj(lto.limited_time_offer) ? lto.limited_time_offer : lto;
  return inner.has_expiration === true;
}

/** The template's own code: the example of the stored COPY_CODE button, or ''. */
function storedCopyCode(button: Obj): string {
  const raw: unknown = Array.isArray(button.example)
    ? button.example[0]
    : button.example;
  if (typeof raw === 'string') return raw.trim();
  return typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : '';
}

/** §6.4: the template says the agent types the code each time. */
function copyCodeAsks(row: SendableRow): boolean {
  return (row.spec?.buttons ?? []).some(
    (b) => b.type === 'COPY_CODE' && b.whenSending === 'ask',
  );
}

function isAuthentication(row: SendableRow): boolean {
  return row.category === 'AUTHENTICATION' || row.templateType === 'OTP';
}

// ---------------------------------------------------------------- values

class Issues {
  readonly list: SendIssue[] = [];

  add(path: string, rule: SendIssue['rule'], message: string): void {
    this.list.push({ path, rule, message });
  }

  /** A trimmed, valid text value, or null after recording why it isn't. */
  text(
    path: string,
    label: string,
    raw: unknown,
    maxLength?: number,
  ): string | null {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value === '') {
      this.add(path, 'value.required', `Add a value for ${label}.`);
      return null;
    }
    if (BAD_WHITESPACE.test(value)) {
      this.add(
        path,
        'value.format',
        `${label} can’t have line breaks, tabs or more than 4 spaces in a row.`,
      );
      return null;
    }
    if (maxLength !== undefined && [...value].length > maxLength) {
      this.add(
        path,
        'value.format',
        `${label} can be at most ${maxLength} characters.`,
      );
      return null;
    }
    return value;
  }
}

function findVariable(
  values: TemplateSendValues,
  match: Pick<VariableEntry, 'component' | 'key'> &
    Partial<Pick<VariableEntry, 'buttonIndex' | 'cardIndex'>>,
): VariableEntry | undefined {
  return (values.variables ?? []).find(
    (v) =>
      v.component === match.component &&
      v.key === match.key &&
      // A client may send `null` for "none": same as absent.
      (v.buttonIndex ?? null) === (match.buttonIndex ?? null) &&
      (v.cardIndex ?? null) === (match.cardIndex ?? null),
  );
}

/** Named parameters carry their name; a non-numeric key is a name by itself. */
function textParam(
  isNamed: boolean,
  key: string,
  text: string,
): Record<string, unknown> {
  return isNamed || !DIGITS.test(key)
    ? { type: 'text', parameter_name: key, text }
    : { type: 'text', text };
}

function substitute(text: string, lookup: ReadonlyMap<string, string>): string {
  return text.replace(PLACEHOLDER, (whole, key: string) =>
    lookup.has(key) ? (lookup.get(key) as string) : whole,
  );
}

// ---------------------------------------------------------------- build

interface Built {
  components: MetaComponent[];
  issues: SendIssue[];
  text: string;
  header: TemplateHeaderMeta | null;
  body: string;
  footer: string | null;
  buttons: { type: string; text: string }[];
}

interface BuildCtx {
  row: SendableRow;
  values: TemplateSendValues;
  issues: Issues;
  isNamed: boolean;
}

interface BuiltHeader {
  component: MetaComponent | null;
  meta: TemplateHeaderMeta | null;
  line: string | null;
}

function buildHeader(ctx: BuildCtx, part: Obj | undefined): BuiltHeader {
  const none: BuiltHeader = { component: null, meta: null, line: null };
  if (part === undefined) return none;
  const { values, issues } = ctx;
  const header = values.header;
  const format = upperEnum(part.format);

  if (format === 'TEXT') {
    const text = str(part.text);
    const keys = extractVariables(text, 'HEADER');
    if (keys.length === 0)
      return { component: null, meta: { kind: 'text', text }, line: text };
    const key = keys[0];
    // The HEADER entry of `variables` is what FE-1's test send and FE-3 send;
    // `header.text` is the fallback for an older client.
    const entry = findVariable(values, { component: 'HEADER', key });
    const raw = entry?.value ?? (header && 'text' in header ? header.text : '');
    const value = issues.text(`variables.HEADER.${key}`, `{{${key}}}`, raw);
    if (value === null)
      return { ...none, meta: { kind: 'text', text }, line: text };
    const shown = substitute(text, new Map([[key, value]]));
    return {
      component: {
        type: 'header',
        parameters: [textParam(ctx.isNamed, key, value)],
      },
      meta: { kind: 'text', text: shown },
      line: shown,
    };
  }

  if (format === 'IMAGE' || format === 'VIDEO' || format === 'DOCUMENT') {
    const media = header && 'media' in header ? header.media : undefined;
    const raw = typeof media?.link === 'string' ? media.link.trim() : '';
    if (raw === '') {
      issues.add('header', 'value.required', 'Add the file for the header.');
      return none;
    }
    const link = publicHttpsHref(raw);
    if (link === null) {
      issues.add('header', 'value.format', LINK_MESSAGE);
      return none;
    }
    const kind = format.toLowerCase() as 'image' | 'video' | 'document';
    const filename = kind === 'document' ? safeFilename(media?.filename) : '';
    const file: Record<string, unknown> = { link };
    if (filename !== '') file.filename = filename;
    return {
      component: { type: 'header', parameters: [{ type: kind, [kind]: file }] },
      meta:
        filename !== '' ? { kind, url: link, filename } : { kind, url: link },
      line: null,
    };
  }

  if (format === 'LOCATION') {
    const place = header && 'location' in header ? header.location : undefined;
    if (!place) {
      issues.add('header', 'value.required', 'Add the place for the header.');
      return none;
    }
    const name = str(place.name).trim();
    const address = str(place.address).trim();
    const valid =
      Number.isFinite(place.latitude) &&
      Number.isFinite(place.longitude) &&
      Math.abs(place.latitude) <= 90 &&
      Math.abs(place.longitude) <= 180;
    if (name.length > LOCATION_TEXT_MAX || address.length > LOCATION_TEXT_MAX) {
      issues.add(
        'header',
        'value.format',
        `The name and address of the header place must be ${LOCATION_TEXT_MAX} characters or fewer.`,
      );
      return none;
    }
    if (!valid || name === '' || address === '') {
      issues.add(
        'header',
        'value.format',
        'The header place needs a name, an address and a valid position.',
      );
      return none;
    }
    return {
      component: {
        type: 'header',
        parameters: [
          {
            type: 'location',
            location: {
              latitude: place.latitude,
              longitude: place.longitude,
              name,
              address,
            },
          },
        ],
      },
      meta: { kind: 'location', name, address },
      line: null,
    };
  }
  return none;
}

/**
 * Meta matches a positional parameter by its place in the array, so `{{2}}`
 * written before `{{1}}` must still go out second. Named keys keep the order
 * of first appearance (they travel with their name).
 */
function sendOrder(keys: string[], isNamed: boolean): string[] {
  if (isNamed || !keys.every((k) => DIGITS.test(k))) return keys;
  return [...keys].sort((a, b) => Number(a) - Number(b));
}

/** Text params for every variable of `text`: numbered ones ascending, named ones as written. */
function textParams(
  ctx: BuildCtx,
  text: string,
  component: 'BODY' | 'CARD_BODY',
  cardIndex?: number,
): { parameters: Record<string, unknown>[]; resolved: Map<string, string> } {
  const parameters: Record<string, unknown>[] = [];
  const resolved = new Map<string, string>();
  for (const key of sendOrder(extractVariables(text, component), ctx.isNamed)) {
    const entry = findVariable(ctx.values, { component, key, cardIndex });
    const path =
      cardIndex === undefined
        ? `variables.${component}.${key}`
        : `variables.${component}.${cardIndex}.${key}`;
    const value = ctx.issues.text(path, `{{${key}}}`, entry?.value);
    if (value === null) continue;
    resolved.set(key, value);
    parameters.push(textParam(ctx.isNamed, key, value));
  }
  return { parameters, resolved };
}

/** The `button` components of one button list (a template's or a card's). */
function buildButtons(
  ctx: BuildCtx,
  buttons: Obj[],
  scope: { cardIndex?: number; isLto: boolean },
): MetaComponent[] {
  const out: MetaComponent[] = [];
  const { values, issues } = ctx;
  const inCard = scope.cardIndex !== undefined;
  buttons.forEach((button, i) => {
    const index = String(i); // counts ALL buttons, whatever their type
    switch (upperEnum(button.type)) {
      case 'URL': {
        const keys = extractVariables(str(button.url), 'BUTTON');
        if (keys.length === 0) return; // static URL
        const entry = findVariable(values, {
          component: inCard ? 'CARD_BUTTON' : 'BUTTON',
          key: keys[0],
          buttonIndex: i,
          cardIndex: scope.cardIndex,
        });
        const path = inCard
          ? `variables.CARD_BUTTON.${scope.cardIndex}.${i}.${keys[0]}`
          : `variables.BUTTON.${i}.${keys[0]}`;
        const value = issues.text(
          path,
          `the link of button ${i + 1}`,
          entry?.value,
        );
        if (value === null) return;
        out.push({
          type: 'button',
          sub_type: 'url',
          index,
          parameters: [{ type: 'text', text: encodeURIComponent(value) }],
        });
        return;
      }
      case 'QUICK_REPLY':
        out.push({
          type: 'button',
          sub_type: 'quick_reply',
          index,
          parameters: [{ type: 'payload', payload: str(button.text) }],
        });
        return;
      case 'COPY_CODE': {
        if (inCard) return;
        // No code sent: "This code every time" (§6.4) uses the template's own
        // code; a template that asks for it each time has no such fallback.
        const given =
          typeof values.copyCode === 'string' && values.copyCode.trim() !== '';
        const raw =
          given || copyCodeAsks(ctx.row)
            ? values.copyCode
            : storedCopyCode(button);
        const code = issues.text(
          'copyCode',
          'the code',
          raw,
          scope.isLto ? LTO_COPY_CODE_MAX : COPY_CODE_MAX,
        );
        if (code === null) return;
        out.push({
          type: 'button',
          sub_type: 'copy_code',
          index,
          parameters: [{ type: 'coupon_code', coupon_code: code }],
        });
        return;
      }
      case 'FLOW':
        out.push({
          type: 'button',
          sub_type: 'flow',
          index,
          parameters: [{ type: 'action', action: { flow_token: 'unused' } }],
        });
        return;
      default:
        return; // CATALOG, PHONE_NUMBER, VOICE_CALL …: nothing to fill
    }
  });
  return out;
}

function buildCards(ctx: BuildCtx, carousel: Obj): MetaComponent | null {
  const cards = Array.isArray(carousel.cards) ? carousel.cards : [];
  const out: MetaComponent[] = [];
  cards.forEach((card: unknown, cardIndex) => {
    const parts =
      isObj(card) && Array.isArray(card.components)
        ? card.components.filter(isObj)
        : [];
    const byType = (type: string) =>
      parts.find((p) => upperEnum(p.type) === type);
    const components: MetaComponent[] = [];

    const header = byType('HEADER');
    const format = upperEnum(header?.format);
    if (format === 'IMAGE' || format === 'VIDEO') {
      const entry = ctx.values.cards?.find((c) => c.cardIndex === cardIndex);
      const raw =
        typeof entry?.media?.link === 'string' ? entry.media.link.trim() : '';
      const link = publicHttpsHref(raw);
      if (raw === '')
        ctx.issues.add(
          `cards.${cardIndex}.media`,
          'value.required',
          `Add the file for card ${cardIndex + 1}.`,
        );
      else if (link === null)
        ctx.issues.add(
          `cards.${cardIndex}.media`,
          'value.format',
          LINK_MESSAGE,
        );
      else {
        const kind = format.toLowerCase();
        components.push({
          type: 'header',
          parameters: [{ type: kind, [kind]: { link } }],
        });
      }
    }

    const body = byType('BODY');
    if (body) {
      const { parameters } = textParams(
        ctx,
        str(body.text),
        'CARD_BODY',
        cardIndex,
      );
      if (parameters.length > 0) components.push({ type: 'body', parameters });
    }

    const buttons = byType('BUTTONS');
    if (buttons && Array.isArray(buttons.buttons))
      components.push(
        ...buildButtons(ctx, buttons.buttons.filter(isObj), {
          cardIndex,
          isLto: false,
        }),
      );

    out.push({ card_index: cardIndex, components });
  });
  return out.length > 0 ? { type: 'carousel', cards: out } : null;
}

/** Authentication: the code goes in the body AND in the (OTP) button. */
function buildAuthentication(ctx: BuildCtx, parts: Parts): MetaComponent[] {
  const code = ctx.issues.text(
    'variables.BODY.1',
    'the code',
    findVariable(ctx.values, { component: 'BODY', key: '1' })?.value,
    AUTH_CODE_MAX,
  );
  if (code === null) return [];
  const button = parts.buttons.findIndex((b) =>
    ['OTP', 'URL'].includes(upperEnum(b.type)),
  );
  return [
    { type: 'body', parameters: [{ type: 'text', text: code }] },
    {
      type: 'button',
      sub_type: 'url',
      index: String(Math.max(button, 0)),
      parameters: [{ type: 'text', text: code }],
    },
  ];
}

function buildLto(ctx: BuildCtx, lto: Obj): MetaComponent | null {
  if (!hasExpiration(lto)) return null;
  const raw = ctx.values.ltoExpiresAt;
  if (typeof raw !== 'string' || raw.trim() === '') {
    ctx.issues.add(
      'ltoExpiresAt',
      'value.required',
      'Add when the offer ends.',
    );
    return null;
  }
  const at = Date.parse(raw.trim());
  if (Number.isNaN(at)) {
    ctx.issues.add(
      'ltoExpiresAt',
      'value.format',
      'The end time isn’t a valid date.',
    );
    return null;
  }
  return {
    type: 'limited_time_offer',
    parameters: [
      {
        type: 'limited_time_offer',
        limited_time_offer: { expiration_time_ms: at },
      },
    ],
  };
}

function build(row: SendableRow, values: TemplateSendValues): Built {
  const parts = partsOf(row);
  const issues = new Issues();
  const ctx: BuildCtx = {
    row,
    values,
    issues,
    isNamed: upperEnum(row.parameterFormat) === 'NAMED',
  };
  const components: MetaComponent[] = [];
  const header = buildHeader(ctx, parts.header);
  if (header.component) components.push(header.component);

  const bodyText = str(parts.body?.text);
  let bodyShown = bodyText;
  if (isAuthentication(row)) {
    components.push(...buildAuthentication(ctx, parts));
  } else {
    if (parts.lto) {
      const lto = buildLto(ctx, parts.lto);
      if (lto) components.push(lto);
    }
    if (parts.body) {
      const { parameters, resolved } = textParams(ctx, bodyText, 'BODY');
      if (parameters.length > 0) components.push({ type: 'body', parameters });
      bodyShown = substitute(bodyText, resolved);
    }
    components.push(
      ...buildButtons(ctx, parts.buttons, {
        isLto: parts.lto !== undefined,
      }),
    );
    if (parts.carousel) {
      const carousel = buildCards(ctx, parts.carousel);
      if (carousel) components.push(carousel);
    }
  }

  const footer = parts.footer ? str(parts.footer.text) : '';
  return {
    components,
    issues: issues.list,
    text: [header.line, bodyShown, footer]
      .filter((line): line is string => line !== null && line !== '')
      .join('\n'),
    header: header.meta,
    body: bodyShown,
    footer: footer === '' ? null : footer,
    buttons: parts.buttons.map((b) => {
      const type = upperEnum(b.type);
      return {
        type,
        text: type === 'COPY_CODE' ? COPY_CODE_BUTTON_TEXT : str(b.text),
      };
    }),
  };
}

// ---------------------------------------------------------------- public

/** Meta's send `components` from the stored template and the client's values. */
export function compileSendComponents(
  row: SendableRow,
  values: TemplateSendValues,
): { components: Record<string, unknown>[]; issues: SendIssue[] } {
  const { components, issues } = build(row, values);
  return { components, issues };
}

/** The message as stored in the inbox: plain text plus `metadata.template`. */
export function renderTemplateMessage(
  row: SendableRow,
  values: TemplateSendValues,
): { text: string; meta: TemplateMessageMeta } {
  const built = build(row, values);
  return {
    text: built.text,
    meta: {
      templateId: row.id,
      name: row.name,
      language: toMetaLanguage(row.language),
      category: row.category,
      header: built.header,
      body: built.body,
      footer: built.footer,
      buttons: built.buttons,
    },
  };
}

/**
 * The type of the row. A row from before migration 0109 has no stored
 * `template_type`: it is worked out from the stored components with the same
 * `parseComponents` the template sync uses, so the send gate, the picker and
 * the next sync all agree. NULL is never read as "sendable by default".
 */
export function effectiveTemplateType(row: SendableRow): TemplateType {
  if (row.templateType !== null && row.templateType !== undefined)
    return row.templateType;
  if (row.spec) return row.spec.type;
  return parseComponents({
    category: row.category,
    parameter_format: row.parameterFormat,
    components: Array.isArray(row.components) ? row.components : [],
  }).type;
}

/**
 * Whether Inbox can send this template. `mpm`: a catalog template with a
 * multi-product button (needs product picking, §10-D8). `unsupported`: a
 * template of a kind we can't build values for (product carousel, SPM, order
 * details …), unless it is a limited-time offer.
 */
export function sendSupport(row: SendableRow): SendSupport {
  const parts = partsOf(row);
  const type = effectiveTemplateType(row);
  if (
    type === 'CATALOG' &&
    parts.buttons.some((b) => upperEnum(b.type) === 'MPM')
  )
    return 'mpm';
  if (type === 'OTHER' && parts.lto === undefined) return 'unsupported';
  return 'ok';
}

function hasCopyCode(spec: TemplateSpec, parts: Parts): boolean {
  return (
    spec.buttons.some((b) => b.type === 'COPY_CODE') ||
    parts.buttons.some((b) => upperEnum(b.type) === 'COPY_CODE')
  );
}

/** How many values the agent must fill by hand before Send (the picker's `needsInput`). */
export function countAskInputs(row: SendableRow): number {
  const parts = partsOf(row);
  // An offer with no countdown has nothing for the agent to fill.
  const lto = parts.lto !== undefined && hasExpiration(parts.lto) ? 1 : 0;
  const spec = row.spec;

  if (spec) {
    let count = spec.variables.filter((v) => v.fillFrom.kind === 'ask').length;
    const header = spec.header;
    if (header && header.format !== 'TEXT') {
      const asks =
        header.format === 'LOCATION'
          ? header.whenSending.kind === 'ask'
          : header.whenSending === 'ask';
      if (asks) count += 1;
    }
    count += (spec.carousel?.cards ?? []).filter(
      (card) => card.header.whenSending === 'ask',
    ).length;
    // Absent `whenSending` is "This code every time" (§6.4): nothing to ask,
    // as long as the stored button has a code to send.
    const storedCode = parts.buttons.some(
      (b) => upperEnum(b.type) === 'COPY_CODE' && storedCopyCode(b) !== '',
    );
    if (copyCodeAsks(row) || (!storedCode && hasCopyCode(spec, parts)))
      count += 1;
    return count + lto;
  }

  // No spec (a template made in WhatsApp Manager): every variable is asked.
  let count = lto;
  if (parts.header) {
    const format = upperEnum(parts.header.format);
    if (format === 'TEXT')
      count += extractVariables(str(parts.header.text), 'HEADER').length;
    else if (['IMAGE', 'VIDEO', 'DOCUMENT', 'LOCATION'].includes(format))
      count += 1;
  }
  if (parts.body)
    count += extractVariables(str(parts.body.text), 'BODY').length;
  for (const button of parts.buttons) {
    const type = upperEnum(button.type);
    if (type === 'URL')
      count += extractVariables(str(button.url), 'BUTTON').length;
    // No spec says "ask": the template's own code is sent when it has one.
    else if (type === 'COPY_CODE' && storedCopyCode(button) === '') count += 1;
  }
  return count;
}
