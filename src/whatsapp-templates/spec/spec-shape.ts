// The structural ("shape") check of a TemplateSpec, spec §4 and §5.5.
// Hand-written because class-validator cannot express the §4 unions; it is
// specific to this product's own template contract.
//
// Shape only: discriminants, enum values, required keys and the SHAPE_* caps.
// A half-typed draft (body over 1,024, no body at all, a bad URL) passes, because
// Meta's rules (§6) are checked at submit, not here.

import { ALLOWED_TYPES } from '../lib/template-status';
import { SHAPE_LIST_MAX, SHAPE_TEXT_MAX } from '../whatsapp-template-limits';
import type { TemplateIssue } from '../types/template-api.types';
import type {
  TemplateCategory,
  TemplateSpec,
  TemplateType,
} from '../types/template-spec.types';

/** The only rule ids this check raises (closed on purpose; TemplateIssue.rule is a plain string). */
export type ShapeRule = 'shape' | 'type.pair';

export interface ShapeIssue extends TemplateIssue {
  rule: ShapeRule;
}

export type ShapeResult =
  | { ok: true; spec: TemplateSpec }
  | { ok: false; issues: ShapeIssue[] };

const CATEGORIES: readonly TemplateCategory[] = [
  'MARKETING',
  'UTILITY',
  'AUTHENTICATION',
];
const TYPES: readonly TemplateType[] = [
  'DEFAULT',
  'CATALOG',
  'FLOW',
  'CALL_PERMISSION',
  'CAROUSEL',
  'OTP',
  'OTHER',
];
const PARAMETER_FORMATS = ['POSITIONAL', 'NAMED'] as const;
const FILE_HEADER_FORMATS = ['IMAGE', 'VIDEO', 'DOCUMENT'] as const;
const CARD_HEADER_FORMATS = ['IMAGE', 'VIDEO'] as const;
const WHEN_SENDING_FILE = ['template_file', 'ask'] as const;
const WHEN_SENDING_COPY_CODE = ['template_code', 'ask'] as const;
const URL_TYPES = ['STATIC', 'DYNAMIC'] as const;
const FLOW_ICONS = ['DEFAULT', 'DOCUMENT', 'PROMOTION', 'REVIEW'] as const;
const BUTTON_TYPES = [
  'QUICK_REPLY',
  'URL',
  'PHONE_NUMBER',
  'COPY_CODE',
  'VOICE_CALL',
  'FLOW',
  'CATALOG',
  'MPM',
  'SHARE_CONTACT',
] as const;
const VARIABLE_COMPONENTS = [
  'HEADER',
  'BODY',
  'BUTTON',
  'CARD_BODY',
  'CARD_BUTTON',
] as const;
const OTP_DELIVERY = ['ZERO_TAP', 'ONE_TAP', 'COPY_CODE'] as const;
const CATALOG_FORMATS = ['CATALOG', 'MPM'] as const;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function join(path: string, key: string | number): string {
  return path === '' ? String(key) : `${path}.${key}`;
}

class ShapeChecker {
  readonly issues: ShapeIssue[] = [];

  /** The one accumulator: records the issue when `cond` is false. */
  check(
    path: string,
    cond: boolean,
    message: string,
    rule: ShapeRule = 'shape',
  ): boolean {
    if (!cond) this.issues.push({ path, rule, message });
    return cond;
  }

  object(path: string, v: unknown, what: string): v is Obj {
    return this.check(path, isObj(v), `${what} must be an object.`);
  }

  text(path: string, v: unknown): v is string {
    if (!this.check(path, typeof v === 'string', 'Must be text.')) return false;
    return this.check(
      path,
      (v as string).length <= SHAPE_TEXT_MAX,
      `Must be at most ${SHAPE_TEXT_MAX} characters.`,
    );
  }

  nullableText(path: string, v: unknown): void {
    if (v !== null) this.text(path, v);
  }

  number(path: string, v: unknown): v is number {
    return this.check(
      path,
      typeof v === 'number' && Number.isFinite(v),
      'Must be a number.',
    );
  }

  nullableNumber(path: string, v: unknown): void {
    if (v !== null) this.number(path, v);
  }

  optionalNumber(path: string, v: unknown): void {
    if (v !== undefined) this.number(path, v);
  }

  bool(path: string, v: unknown): void {
    this.check(path, typeof v === 'boolean', 'Must be true or false.');
  }

  oneOf<T extends string>(
    path: string,
    v: unknown,
    values: readonly T[],
  ): v is T {
    return this.check(
      path,
      typeof v === 'string' && (values as readonly string[]).includes(v),
      `Must be one of: ${values.join(', ')}.`,
    );
  }

  /** An array within the list cap. Returns it when usable so the caller can walk it. */
  list(path: string, v: unknown): unknown[] | null {
    if (!this.check(path, Array.isArray(v), 'Must be a list.')) return null;
    const items = v as unknown[];
    if (
      !this.check(
        path,
        items.length <= SHAPE_LIST_MAX,
        `Must have at most ${SHAPE_LIST_MAX} items.`,
      )
    )
      return null;
    return items;
  }
}

function checkMediaRef(c: ShapeChecker, path: string, v: unknown): void {
  if (v === null) return;
  if (!c.object(path, v, 'A sample')) return;
  if (!c.oneOf(join(path, 'source'), v.source, ['library', 'upload', 'meta']))
    return;
  if (v.source === 'meta') {
    c.text(join(path, 'url'), v.url);
    return;
  }
  const required =
    v.source === 'library'
      ? ['mediaItemId', 'url', 'name', 'mimeType']
      : ['r2Key', 'url', 'name', 'mimeType'];
  for (const key of required) c.text(join(path, key), v[key]);
  c.number(join(path, 'sizeBytes'), v.sizeBytes);
  for (const key of ['width', 'height', 'durationSec', 'pageCount'])
    c.optionalNumber(join(path, key), v[key]);
  if (v.source === 'library' && v.folderName !== undefined)
    c.nullableText(join(path, 'folderName'), v.folderName);
}

function checkHeader(c: ShapeChecker, path: string, v: unknown): void {
  if (v === null) return;
  if (!c.object(path, v, 'The header')) return;
  const formatPath = join(path, 'format');
  if (
    !c.oneOf(formatPath, v.format, ['TEXT', ...FILE_HEADER_FORMATS, 'LOCATION'])
  )
    return;
  if (v.format === 'TEXT') {
    c.text(join(path, 'text'), v.text);
  } else if (v.format === 'LOCATION') {
    const wsPath = join(path, 'whenSending');
    if (!c.object(wsPath, v.whenSending, 'whenSending')) return;
    if (!c.oneOf(join(wsPath, 'kind'), v.whenSending.kind, ['ask', 'place']))
      return;
    if (v.whenSending.kind === 'place')
      c.text(join(wsPath, 'placeId'), v.whenSending.placeId);
  } else {
    checkMediaRef(c, join(path, 'sample'), v.sample);
    c.oneOf(join(path, 'whenSending'), v.whenSending, WHEN_SENDING_FILE);
  }
}

function checkButton(c: ShapeChecker, path: string, v: unknown): void {
  if (!c.object(path, v, 'A button')) return;
  if (!c.oneOf(join(path, 'type'), v.type, BUTTON_TYPES)) return;
  const text = (key = 'text') => c.text(join(path, key), v[key]);
  switch (v.type) {
    case 'QUICK_REPLY':
    case 'SHARE_CONTACT':
      text();
      return;
    case 'URL':
      text();
      text('url');
      c.oneOf(join(path, 'urlType'), v.urlType, URL_TYPES);
      return;
    case 'PHONE_NUMBER':
      text();
      text('phoneNumber');
      return;
    case 'COPY_CODE':
      text('example');
      if (v.whenSending !== undefined)
        c.oneOf(
          join(path, 'whenSending'),
          v.whenSending,
          WHEN_SENDING_COPY_CODE,
        );
      return;
    case 'VOICE_CALL':
      text();
      c.nullableNumber(join(path, 'activeForDays'), v.activeForDays);
      return;
    case 'FLOW':
      text();
      text('flowId');
      text('flowName');
      c.oneOf(join(path, 'icon'), v.icon, FLOW_ICONS);
      return;
    case 'CATALOG':
      c.check(
        join(path, 'text'),
        v.text === 'View catalog',
        'Must be “View catalog”.',
      );
      return;
    case 'MPM':
      c.check(
        join(path, 'text'),
        v.text === 'View items',
        'Must be “View items”.',
      );
      return;
  }
}

function checkButtons(c: ShapeChecker, path: string, v: unknown): void {
  const items = c.list(path, v);
  items?.forEach((b, i) => checkButton(c, join(path, i), b));
}

function checkFillFrom(c: ShapeChecker, path: string, v: unknown): void {
  if (!c.object(path, v, 'fillFrom')) return;
  if (
    !c.oneOf(join(path, 'kind'), v.kind, [
      'contact.first_name',
      'contact.phone',
      'ask',
      'same_as',
    ])
  )
    return;
  if (v.kind === 'same_as') {
    c.oneOf(join(path, 'component'), v.component, ['BODY', 'HEADER']);
    c.text(join(path, 'key'), v.key);
  }
}

function checkVariable(c: ShapeChecker, path: string, v: unknown): void {
  if (!c.object(path, v, 'A variable')) return;
  c.oneOf(join(path, 'component'), v.component, VARIABLE_COMPONENTS);
  c.text(join(path, 'key'), v.key);
  c.optionalNumber(join(path, 'buttonIndex'), v.buttonIndex);
  c.optionalNumber(join(path, 'cardIndex'), v.cardIndex);
  c.text(join(path, 'sample'), v.sample);
  checkFillFrom(c, join(path, 'fillFrom'), v.fillFrom);
}

function checkCard(c: ShapeChecker, path: string, v: unknown): void {
  if (!c.object(path, v, 'A card')) return;
  const headerPath = join(path, 'header');
  if (c.object(headerPath, v.header, 'The card header')) {
    c.oneOf(join(headerPath, 'format'), v.header.format, CARD_HEADER_FORMATS);
    checkMediaRef(c, join(headerPath, 'sample'), v.header.sample);
    c.oneOf(
      join(headerPath, 'whenSending'),
      v.header.whenSending,
      WHEN_SENDING_FILE,
    );
  }
  if (v.body !== null) {
    const bodyPath = join(path, 'body');
    if (c.object(bodyPath, v.body, 'The card body'))
      c.text(join(bodyPath, 'text'), v.body.text);
  }
  checkButtons(c, join(path, 'buttons'), v.buttons);
}

function checkOtp(c: ShapeChecker, path: string, v: unknown): void {
  if (v === null) return;
  if (!c.object(path, v, 'The one-time passcode settings')) return;
  c.oneOf(join(path, 'deliveryType'), v.deliveryType, OTP_DELIVERY);
  const appsPath = join(path, 'supportedApps');
  c.list(appsPath, v.supportedApps)?.forEach((app, i) => {
    const appPath = join(appsPath, i);
    if (!c.object(appPath, app, 'An app')) return;
    c.text(join(appPath, 'packageName'), app.packageName);
    c.text(join(appPath, 'signatureHash'), app.signatureHash);
  });
  c.bool(join(path, 'zeroTapTermsAccepted'), v.zeroTapTermsAccepted);
  c.bool(join(path, 'addSecurityRecommendation'), v.addSecurityRecommendation);
  c.nullableNumber(
    join(path, 'codeExpirationMinutes'),
    v.codeExpirationMinutes,
  );
  c.text(join(path, 'buttonText'), v.buttonText);
}

function checkTypePair(c: ShapeChecker, spec: Obj): void {
  const categoryOk = c.oneOf('category', spec.category, CATEGORIES);
  if (!c.oneOf('type', spec.type, TYPES)) return;
  if (spec.type === 'OTHER') {
    c.check(
      'type',
      false,
      'Other templates come from WhatsApp Manager and can’t be built here.',
      'type.pair',
    );
    return;
  }
  if (!categoryOk) return;
  c.check(
    'type',
    ALLOWED_TYPES[spec.category as TemplateCategory].includes(
      spec.type as TemplateType,
    ),
    'This template type isn’t available in this category.',
    'type.pair',
  );
}

/**
 * Structural check of a TemplateSpec (spec §4). Never throws; returns every
 * issue found, with dotted paths (`buttons.2.type`). Meta's rules (§6) are NOT
 * checked here.
 */
export function checkSpecShape(spec: unknown): ShapeResult {
  const c = new ShapeChecker();
  if (!c.object('', spec, 'The template'))
    return { ok: false, issues: c.issues };

  c.check('version', spec.version === 1, 'Must be 1.');
  checkTypePair(c, spec);
  c.oneOf('parameterFormat', spec.parameterFormat, PARAMETER_FORMATS);

  checkHeader(c, 'header', spec.header);

  if (c.object('body', spec.body, 'The body'))
    c.text('body.text', spec.body.text);

  if (spec.footer !== null && c.object('footer', spec.footer, 'The footer'))
    c.text('footer.text', spec.footer.text);

  checkButtons(c, 'buttons', spec.buttons);

  c.list('variables', spec.variables)?.forEach((variable, i) =>
    checkVariable(c, join('variables', i), variable),
  );

  if (
    spec.carousel !== null &&
    c.object('carousel', spec.carousel, 'The carousel')
  )
    c.list('carousel.cards', spec.carousel.cards)?.forEach((card, i) =>
      checkCard(c, join('carousel.cards', i), card),
    );

  if (
    spec.catalog !== null &&
    c.object('catalog', spec.catalog, 'The catalogue')
  )
    c.oneOf('catalog.format', spec.catalog.format, CATALOG_FORMATS);

  c.bool('callPermission', spec.callPermission);
  checkOtp(c, 'otp', spec.otp);
  c.nullableNumber('ttlSeconds', spec.ttlSeconds);
  c.nullableText('categoryHintDismissedFor', spec.categoryHintDismissedFor);

  return c.issues.length === 0
    ? { ok: true, spec: spec as unknown as TemplateSpec }
    : { ok: false, issues: c.issues };
}
