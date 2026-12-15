// The §6.2 field rules, run on submit. A port of the frontend's
// `lib/rules-fields.ts`: same rule ids, same order, same paths, same copy
// (verbatim, `’` included). The shared golden table
// (`whatsapp-template-rules.golden.json`) pins rule + path per case, so change
// a rule on both sides together.
//
// Issue paths are relative to the spec (`body.text`, `buttons.0.url`), never
// prefixed `spec.`. The name rules (`name.*`) run only when a name is given:
// the submit path checks the name through TemplateNamesService.

import { isPhoneNumber } from 'class-validator';
import type { ButtonSpec, TemplateSpec } from '../types/template-spec.types';
import {
  BODY_MAX,
  BUTTON_TEXT_MAX,
  BUTTONS_MAX,
  CARDS,
  COPY_CODE_MAX,
  FOOTER_MAX,
  HEADER_TEXT_MAX,
  NAME_MAX,
  NAME_PATTERN,
  OTP,
  PHONE_MAX,
  TTL,
  URL_MAX,
} from '../whatsapp-template-limits';
import { isDynamicUrl, tokensIn, VAR_TOKEN } from './rule-variables';
import { ALLOWED_TYPES } from './template-status';

/** The §6.2 field rules: inline errors, every one blocks Submit. */
export const FIELD_RULE_IDS = [
  'name.pattern',
  'name.length',
  'header.text.length',
  'header.text.vars',
  'header.text.format',
  'header.text.required',
  'header.text.newline',
  'header.catalog.none',
  'body.required',
  'body.length',
  'body.braces',
  'body.var.chars',
  'vars.sequence',
  'vars.named',
  'footer.length',
  'footer.vars',
  'footer.required',
  'button.text.length',
  'button.text.required',
  'button.text.duplicate',
  'button.count',
  'buttons.grouped',
  'button.url',
  'button.phone',
  'button.copycode',
  'button.flow',
  'button.share_contact.location',
  'cards.count',
  'card.body.length',
  'card.body.required',
  'card.buttons',
  'card.buttons.required',
  'carousel.top.none',
  'otp.package',
  'otp.hash',
  'otp.apps.max',
  'ttl.range',
  'mpm.header',
  'type.pair',
] as const;

export type FieldRuleId = (typeof FIELD_RULE_IDS)[number];

export interface FieldIssue {
  path: string;
  rule: FieldRuleId;
  message: string;
}

// ---- Copy (verbatim from the frontend's FIELD_MESSAGE) ----

export const FIELD_MESSAGE: Record<FieldRuleId, string> = {
  'name.pattern': 'Use lowercase letters, numbers and _ only.',
  'name.length': 'The name can be 512 characters at most.',
  'header.text.length': 'The header can be 60 characters at most.',
  'header.text.vars': 'A header can have one variable at most.',
  'header.text.format': 'Headers can’t use *, _, ~ or `.',
  'header.text.required': 'Add header text, or choose No header.',
  'header.text.newline': 'Header text has to fit on one line.',
  'header.catalog.none': 'Catalog templates have no header.',
  'body.required': 'Write the message text.',
  'body.length': 'The body can be 1,024 characters at most.',
  'body.braces': 'Close every {{ with }}.',
  'body.var.chars': 'Variables can’t contain #, $ or %.',
  'vars.sequence': 'Number the variables 1, 2, 3 in order.',
  'vars.named': 'Name variables with lowercase letters and _, each name once.',
  'footer.length': 'The footer can be 60 characters at most.',
  'footer.vars': 'Footers can’t have variables.',
  'footer.required': 'Add footer text, or remove the footer.',
  'button.text.length': 'Button text can be 25 characters at most.',
  'button.text.required': 'Add a label to this button.',
  'button.text.duplicate': 'Two buttons can’t have the same label.',
  'button.count':
    'Up to 10 buttons: 2 websites and 1 each of phone, offer code, call and flow.',
  'buttons.grouped':
    'Keep quick replies together and calls to action together.',
  'button.url': 'Enter a full https:// link.',
  'button.phone': 'Enter a valid phone number with its country code.',
  'button.copycode': 'Use 1 to 20 letters and numbers.',
  'button.flow': 'Choose a published Flow.',
  'button.share_contact.location':
    'Share contact info can’t be used with a location header.',
  'cards.count': 'A carousel needs 2 to 10 cards.',
  'card.body.length': 'Card text can be 160 characters at most.',
  'card.body.required': 'Add text to card {n}.',
  'card.buttons': 'Up to 2 buttons per card: website, phone or quick reply.',
  'card.buttons.required': 'Add a button to card {n}.',
  'carousel.top.none':
    'Carousel templates keep their header and buttons inside the cards.',
  'otp.package': 'Use a package name like com.example.app.',
  'otp.hash': 'The signature hash is exactly 11 characters.',
  'otp.apps.max': 'Up to 5 apps.',
  'ttl.range': 'Choose a validity Meta allows for this category.',
  'mpm.header': 'A multi-product message needs a header.',
  'type.pair': 'This type isn’t available for this category.',
};

/** The card rules name the card by its 1-based number. */
const cardMessage = (
  rule: 'card.body.required' | 'card.buttons.required',
  cardNumber: number,
) => FIELD_MESSAGE[rule].replace('{n}', String(cardNumber));

/** `button.url` on a dynamic link whose end is not exactly one `{{1}}`. */
const DYNAMIC_URL_MESSAGE = 'A dynamic link ends with {{1}}.';
/** `button.count` on a catalogue template: its one button is Meta's, alone. */
const FIXED_BUTTON_MESSAGE = 'One button, text set by Meta.';

// ---- Checks ----

const DIGITS = /^\d+$/;
const NAMED_KEY = /^[a-z_]+$/;
const VAR_FORBIDDEN_CHARS = /[#$%]/;
const HEADER_FORMATTING = /[*_~`]/;
const COPY_CODE = /^[A-Za-z0-9]+$/;
const PACKAGE_NAME = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/;
const SIGNATURE_HASH = new RegExp(`^[A-Za-z0-9+/=]{${OTP.hashLength}}$`);
const DYNAMIC_SUFFIX = '{{1}}';
const CARD_BUTTON_TYPES: readonly ButtonSpec['type'][] = [
  'QUICK_REPLY',
  'URL',
  'PHONE_NUMBER',
];

export const isPackageName = (name: string) =>
  name.length <= OTP.packageMax && PACKAGE_NAME.test(name);
export const isValidApp = (app: {
  packageName: string;
  signatureHash: string;
}) => isPackageName(app.packageName) && SIGNATURE_HASH.test(app.signatureHash);

/**
 * A WhatsApp button number: "+" and the country code, at most `PHONE_MAX` as
 * E.164. Mirrors the frontend's `parseWhatsAppNumber(...).ok` (no default
 * country), with class-validator's `isPhoneNumber` for the number itself.
 */
export function isWhatsAppNumber(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed === '') return false;
  const digitCount = trimmed.replace(/\D/g, '').length;
  if (digitCount === 0 || digitCount + 1 > PHONE_MAX) return false;
  if (!trimmed.startsWith('+')) return false;
  return isPhoneNumber(trimmed);
}

function isAllowedPair(spec: TemplateSpec): boolean {
  return ALLOWED_TYPES[spec.category]?.includes(spec.type) ?? false;
}

// ---- §6.2 field rules ----

type Push = (path: string, rule: FieldRuleId, message?: string) => void;

/**
 * The variable checks on one typed text (header, body, card body). Named keys
 * are unique across the template, so `seenNamed` carries the earlier texts' keys.
 */
function variableIssues(
  text: string,
  path: string,
  spec: TemplateSpec,
  seenNamed: Set<string>,
  push: Push,
): void {
  const stray = text.replace(VAR_TOKEN, '');
  if (stray.includes('{{') || stray.includes('}}')) push(path, 'body.braces');
  // `{{ 1 }}` (spaces inside) and `{{{1}}}` (a third brace) are read as variables by us but not by Meta.
  if (
    [...text.matchAll(VAR_TOKEN)].some((m) => m[0] !== `{{${m[1]}}}`) ||
    /\{\{\{|\}\}\}/.test(text)
  )
    push(path, 'body.braces');
  const keys = tokensIn(text);
  for (const key of keys) {
    if (VAR_FORBIDDEN_CHARS.test(key)) push(path, 'body.var.chars');
    else if (
      key === '' ||
      (spec.parameterFormat === 'POSITIONAL' && !DIGITS.test(key))
    )
      push(path, 'body.braces');
    else if (
      spec.parameterFormat === 'NAMED' &&
      (!NAMED_KEY.test(key) || seenNamed.has(key))
    )
      push(path, 'vars.named');
  }
  if (spec.parameterFormat === 'NAMED')
    keys.forEach((key) => seenNamed.add(key));
  else if (
    keys
      .filter((key) => DIGITS.test(key))
      .some((key, i) => key !== String(i + 1))
  )
    push(path, 'vars.sequence');
}

function isHttpsUrl(url: string): boolean {
  if (!/^https:\/\//i.test(url) || /[\s{}]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.includes('.');
  } catch {
    return false;
  }
}

/** §6.2 `button.url`: a full https link of at most 2,000 characters; DYNAMIC ends with exactly one `{{1}}`. */
function urlMessage(b: Extract<ButtonSpec, { type: 'URL' }>): string | null {
  const hasSuffix = isDynamicUrl(b.url);
  if (b.urlType === 'DYNAMIC' || hasSuffix) {
    const base = b.url.trimEnd().slice(0, -DYNAMIC_SUFFIX.length);
    if (
      b.urlType !== 'DYNAMIC' ||
      !hasSuffix ||
      base.includes('{{') ||
      base.includes('}}')
    )
      return DYNAMIC_URL_MESSAGE;
    return isHttpsUrl(base) && b.url.length <= URL_MAX
      ? null
      : FIELD_MESSAGE['button.url'];
  }
  return isHttpsUrl(b.url) && b.url.length <= URL_MAX
    ? null
    : FIELD_MESSAGE['button.url'];
}

/** Meta rejects two buttons with the same label (trimmed, case-sensitive, per list); an empty label is `button.text.required`'s. */
function duplicateLabelIssues(
  buttons: ButtonSpec[],
  path: string,
  push: Push,
): void {
  const seen = new Set<string>();
  buttons.forEach((b, i) => {
    if (!('text' in b) || b.type === 'CATALOG' || b.type === 'MPM') return;
    const label = b.text.trim();
    if (label === '') return;
    if (seen.has(label)) push(`${path}.${i}.text`, 'button.text.duplicate');
    seen.add(label);
  });
}

/** The checks one button gets wherever it sits (template or card). */
function buttonFieldIssues(b: ButtonSpec, path: string, push: Push): void {
  // Meta sets the text of CATALOG and MPM buttons itself; COPY_CODE has no text.
  if ('text' in b && b.type !== 'CATALOG' && b.type !== 'MPM') {
    if (b.text.trim() === '') push(`${path}.text`, 'button.text.required');
    else if (b.text.length > BUTTON_TEXT_MAX)
      push(`${path}.text`, 'button.text.length');
  }
  switch (b.type) {
    case 'URL': {
      const message = urlMessage(b);
      if (message) push(`${path}.url`, 'button.url', message);
      break;
    }
    case 'PHONE_NUMBER':
      if (!isWhatsAppNumber(b.phoneNumber))
        push(`${path}.phoneNumber`, 'button.phone');
      break;
    case 'COPY_CODE':
      if (b.example.length > COPY_CODE_MAX || !COPY_CODE.test(b.example))
        push(`${path}.example`, 'button.copycode');
      break;
    case 'FLOW':
      if (b.flowId.trim() === '') push(`${path}.flowId`, 'button.flow');
      break;
  }
}

const countOf = (buttons: ButtonSpec[], type: ButtonSpec['type']) =>
  buttons.filter((b) => b.type === type).length;

function buttonsIssues(spec: TemplateSpec, push: Push): void {
  const { buttons } = spec;
  const isFixed = (b: ButtonSpec) => b.type === 'CATALOG' || b.type === 'MPM';
  const fixedType = spec.catalog?.format ?? 'CATALOG';
  const breaksFixed =
    spec.type === 'CATALOG'
      ? buttons.length !== 1 || buttons[0].type !== fixedType
      : buttons.some(isFixed);
  const overCount =
    buttons.length > BUTTONS_MAX.total ||
    countOf(buttons, 'URL') > BUTTONS_MAX.URL ||
    countOf(buttons, 'PHONE_NUMBER') > BUTTONS_MAX.PHONE_NUMBER ||
    countOf(buttons, 'COPY_CODE') > BUTTONS_MAX.COPY_CODE ||
    countOf(buttons, 'VOICE_CALL') > BUTTONS_MAX.VOICE_CALL ||
    countOf(buttons, 'FLOW') > BUTTONS_MAX.FLOW;
  if (breaksFixed) push('buttons', 'button.count', FIXED_BUTTON_MESSAGE);
  else if (overCount) push('buttons', 'button.count');

  const isQuick = buttons.map((b) => b.type === 'QUICK_REPLY');
  const switches = isQuick.filter(
    (quick, i) => i > 0 && quick !== isQuick[i - 1],
  ).length;
  if (switches > 1) push('buttons', 'buttons.grouped');

  duplicateLabelIssues(buttons, 'buttons', push);
  buttons.forEach((b, i) => {
    buttonFieldIssues(b, `buttons.${i}`, push);
    if (b.type === 'SHARE_CONTACT' && spec.header?.format === 'LOCATION')
      push(`buttons.${i}`, 'button.share_contact.location');
  });
}

function cardsIssues(
  spec: TemplateSpec,
  seenNamed: Set<string>,
  push: Push,
): void {
  const cards = spec.carousel?.cards ?? [];
  if (cards.length < CARDS.min || cards.length > CARDS.max)
    push('carousel.cards', 'cards.count');
  cards.forEach((card, i) => {
    const at = `carousel.cards.${i}`;
    if (card.body) {
      if (card.body.text.trim() === '')
        push(
          `${at}.body.text`,
          'card.body.required',
          cardMessage('card.body.required', i + 1),
        );
      if (card.body.text.length > CARDS.bodyMax)
        push(`${at}.body.text`, 'card.body.length');
      variableIssues(card.body.text, `${at}.body.text`, spec, seenNamed, push);
    }
    const breaksButtons =
      card.buttons.length > CARDS.buttonsMax ||
      card.buttons.some((b) => !CARD_BUTTON_TYPES.includes(b.type)) ||
      countOf(card.buttons, 'PHONE_NUMBER') > 1;
    if (breaksButtons) push(`${at}.buttons`, 'card.buttons');
    if (card.buttons.length === 0)
      push(
        `${at}.buttons`,
        'card.buttons.required',
        cardMessage('card.buttons.required', i + 1),
      );
    duplicateLabelIssues(card.buttons, `${at}.buttons`, push);
    card.buttons.forEach((b, j) =>
      buttonFieldIssues(b, `${at}.buttons.${j}`, push),
    );
  });
}

function otpIssues(spec: TemplateSpec, push: Push): void {
  const { otp } = spec;
  if (!otp) return;
  if (otp.deliveryType !== 'COPY_CODE') {
    if (otp.supportedApps.length > OTP.appsMax)
      push('otp.supportedApps', 'otp.apps.max');
    otp.supportedApps.forEach((app, i) => {
      if (!isPackageName(app.packageName))
        push(`otp.supportedApps.${i}.packageName`, 'otp.package');
      if (!SIGNATURE_HASH.test(app.signatureHash))
        push(`otp.supportedApps.${i}.signatureHash`, 'otp.hash');
    });
  }
  if (otp.buttonText.length > OTP.buttonTextMax)
    push('otp.buttonText', 'button.text.length');
}

function isTtlAllowed(spec: TemplateSpec): boolean {
  const ttl = spec.ttlSeconds;
  if (ttl === null) return true;
  if (spec.category === 'MARKETING') return false;
  const range =
    spec.category === 'AUTHENTICATION' ? TTL.AUTHENTICATION : TTL.UTILITY;
  return Number.isInteger(ttl) && ttl >= range.min && ttl <= range.max;
}

/**
 * Every §6.2 issue, in the order the form shows its fields. At most one issue
 * per rule and path. `name` given → the name rules run first, as on the form.
 */
export function fieldIssues(spec: TemplateSpec, name?: string): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const push: Push = (path, rule, message = FIELD_MESSAGE[rule]) => {
    if (!issues.some((i) => i.path === path && i.rule === rule))
      issues.push({ path, rule, message });
  };
  const seenNamed = new Set<string>();

  if (name !== undefined) {
    if (!NAME_PATTERN.test(name)) push('name', 'name.pattern');
    if (name.length > NAME_MAX) push('name', 'name.length');
  }
  if (!isAllowedPair(spec)) push('type', 'type.pair');

  const header = spec.header;
  const isMpm = spec.type === 'CATALOG' && spec.catalog?.format === 'MPM';
  // A catalogue message has no header at all; a multi-product message needs a text one (`mpm.header`).
  const hasNoHeader = spec.type === 'CATALOG' && !isMpm;
  if (hasNoHeader && header !== null) push('header', 'header.catalog.none');
  if (header?.format === 'TEXT' && !hasNoHeader) {
    // A carousel's top-level header is refused outright (`carousel.top.none`); asking for its text too would be noise.
    if (header.text.trim() === '' && spec.type !== 'CAROUSEL')
      push('header.text', 'header.text.required');
    if (/[\r\n]/.test(header.text)) push('header.text', 'header.text.newline');
    if (header.text.length > HEADER_TEXT_MAX)
      push('header.text', 'header.text.length');
    if ([...header.text.matchAll(VAR_TOKEN)].length > 1)
      push('header.text', 'header.text.vars');
    if (HEADER_FORMATTING.test(header.text.replace(VAR_TOKEN, '')))
      push('header.text', 'header.text.format');
    variableIssues(header.text, 'header.text', spec, seenNamed, push);
  }
  if (isMpm && !(header?.format === 'TEXT' && header.text.trim() !== ''))
    push('header', 'mpm.header');

  if (spec.type !== 'OTP') {
    if (spec.body.text.trim() === '') push('body.text', 'body.required');
    if (spec.body.text.length > BODY_MAX) push('body.text', 'body.length');
    variableIssues(spec.body.text, 'body.text', spec, seenNamed, push);
  }

  if (spec.footer) {
    if (spec.footer.text.trim() === '' && spec.type !== 'CAROUSEL')
      push('footer.text', 'footer.required');
    if (spec.footer.text.length > FOOTER_MAX)
      push('footer.text', 'footer.length');
    if (tokensIn(spec.footer.text).length > 0)
      push('footer.text', 'footer.vars');
  }

  buttonsIssues(spec, push);
  if (spec.type === 'CAROUSEL') {
    // Header, footer and buttons live on each card; a top-level one is what Meta refuses.
    if (header !== null) push('header', 'carousel.top.none');
    if (spec.footer !== null) push('footer.text', 'carousel.top.none');
    if (spec.buttons.length > 0) push('buttons', 'carousel.top.none');
    cardsIssues(spec, seenNamed, push);
  }
  if (spec.type === 'OTP') otpIssues(spec, push);
  if (!isTtlAllowed(spec)) push('ttlSeconds', 'ttl.range');
  return issues;
}
