// Compile and parse of a WhatsApp template: spec §5.9, one pure module.
// PARSE (Meta components → TemplateSpec) comes first; COMPILE (`compileSpec`,
// TemplateSpec → Meta's create body) and `emptySpecFor` are at the end. Both are
// round-tripped on `__fixtures__/golden-compile.ts` and `golden-templates.ts`.
//
// Hand-written: it maps Meta's component JSON onto this product's own template
// contract (spec §4), which no package knows about.
//
// Parse never throws. Anything the contract can't represent (an LTO, a product
// carousel, an SPM or order-details button, an unknown component, a header
// format we don't build, a category/type pair outside ALLOWED_TYPES) comes back
// as `{ type: 'OTHER', spec: null }`: read-only, shown from Meta's components.

import { ALLOWED_TYPES } from '../lib/template-status';
import { TTL } from '../whatsapp-template-limits';
import type {
  ButtonSpec,
  CardSpec,
  HeaderSpec,
  MediaRef,
  OtpSpec,
  ParameterFormat,
  TemplateCategory,
  TemplateSpec,
  TemplateType,
  VariableSpec,
} from '../types/template-spec.types';

/** One template row as Meta returns it on GET (the fields parse reads). */
export interface MetaTemplateInput {
  category: string;
  parameter_format?: string | null;
  components: unknown[];
  message_send_ttl_seconds?: number | null;
}

export interface ParsedTemplate {
  type: TemplateType;
  spec: TemplateSpec | null;
}

type Obj = Record<string, unknown>;
type VariableComponent = VariableSpec['component'];
type ButtonContext = { buttonIndex?: number; cardIndex?: number };

const CATEGORIES: readonly TemplateCategory[] = [
  'MARKETING',
  'UTILITY',
  'AUTHENTICATION',
];
const TEMPLATE_PARTS = [
  'HEADER',
  'BODY',
  'FOOTER',
  'BUTTONS',
  'CAROUSEL',
  'CALL_PERMISSION_REQUEST',
] as const;
const CARD_PARTS = ['HEADER', 'BODY', 'BUTTONS'] as const;
const OTP_PARTS = ['BODY', 'FOOTER', 'BUTTONS'] as const;
const FLOW_ICONS = ['DEFAULT', 'DOCUMENT', 'PROMOTION', 'REVIEW'] as const;
/** Button types a card may hold (spec §2.1 CARDS). */
const CARD_BUTTON_TYPES = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'] as const;

const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
const DYNAMIC_URL_SUFFIX = '{{1}}';
const HTTP_URL = /^https?:\/\//i;
const DIGITS = /^\d+$/;

/** Thrown inside parse when Meta's row can't be represented; never escapes. */
class Unrepresentable extends Error {}

function unrepresentable(): never {
  throw new Unrepresentable();
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** A sample value as text: strings as they are, numbers stringified, anything else ''. */
function sampleText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

/** Meta enums arrive in either case (§2.2): read case-insensitively. Non-strings read as ''. */
export function upperEnum(v: unknown): string {
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

/** Webhooks send `en-US` as often as `en_US` (§2.2); we store `en_US`. */
export function normaliseLanguage(code: string): string {
  return code.replace(/-/g, '_');
}

function isDynamicUrl(url: string): boolean {
  return url.trimEnd().endsWith(DYNAMIC_URL_SUFFIX);
}

/**
 * The variable keys in a text, in order of first appearance ('1', '2' or
 * 'first_name'). A button (URL) holds at most Meta's one `{{1}}` suffix, so only
 * that counts there; a `{{…}}` anywhere else in a URL is not a variable.
 */
export function extractVariables(
  text: string,
  component: VariableComponent,
  // Kept for the editor and BE-2's compile, which pass the button/card position; keys don't depend on it.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  ctx?: ButtonContext,
): string[] {
  if (component === 'BUTTON' || component === 'CARD_BUTTON')
    return isDynamicUrl(text) ? ['1'] : [];
  const keys: string[] = [];
  for (const match of text.matchAll(VARIABLE))
    if (!keys.includes(match[1])) keys.push(match[1]);
  return keys;
}

/** Looks up the review sample of a body or header variable in Meta's `example`. */
function textSamples(
  example: unknown,
  part: 'body' | 'header',
): (key: string) => string {
  const ex: Obj = isObj(example) ? example : {};
  const positional: unknown =
    part === 'body'
      ? Array.isArray(ex.body_text)
        ? ex.body_text[0]
        : undefined
      : ex.header_text;
  const named: unknown =
    part === 'body' ? ex.body_text_named_params : ex.header_text_named_params;
  return (key) => {
    if (DIGITS.test(key))
      return Array.isArray(positional)
        ? sampleText(positional[Number(key) - 1])
        : '';
    if (!Array.isArray(named)) return '';
    const param: unknown = named.find((p) => isObj(p) && p.param_name === key);
    return isObj(param) ? sampleText(param.example) : '';
  };
}

function variablesOf(
  text: string,
  component: VariableComponent,
  sample: (key: string) => string,
  ctx: ButtonContext = {},
): VariableSpec[] {
  return extractVariables(text, component, ctx).map((key) => ({
    component,
    key,
    ...ctx,
    sample: sample(key),
    fillFrom: { kind: 'ask' },
  }));
}

/** Components by their UPPERCASE type; an unknown or repeated part is unrepresentable. */
function partsOf(list: unknown, allowed: readonly string[]): Map<string, Obj> {
  if (!Array.isArray(list)) unrepresentable();
  const parts = new Map<string, Obj>();
  for (const component of list) {
    if (!isObj(component)) unrepresentable();
    const type = upperEnum(component.type);
    if (!allowed.includes(type) || parts.has(type)) unrepresentable();
    parts.set(type, component);
  }
  return parts;
}

function buttonList(part: Obj | undefined): Obj[] {
  if (part === undefined) return [];
  if (!Array.isArray(part.buttons)) unrepresentable();
  return part.buttons.map((b: unknown) => (isObj(b) ? b : unrepresentable()));
}

/** A media sample known only as Meta's URL; a bare upload handle is no use to us. */
function metaSample(example: unknown): MediaRef | null {
  const handles = isObj(example) ? example.header_handle : undefined;
  const first: unknown = Array.isArray(handles) ? handles[0] : undefined;
  return typeof first === 'string' && HTTP_URL.test(first)
    ? { source: 'meta', url: first }
    : null;
}

function parseHeader(part: Obj | undefined): {
  header: HeaderSpec | null;
  variables: VariableSpec[];
} {
  if (part === undefined) return { header: null, variables: [] };
  const format = upperEnum(part.format);
  switch (format) {
    case 'TEXT': {
      const text = str(part.text);
      return {
        header: { format, text },
        variables: variablesOf(
          text,
          'HEADER',
          textSamples(part.example, 'header'),
        ),
      };
    }
    case 'IMAGE':
    case 'VIDEO':
    case 'DOCUMENT':
      return {
        header: {
          format,
          sample: metaSample(part.example),
          whenSending: 'template_file',
        },
        variables: [],
      };
    case 'LOCATION':
      return {
        header: { format, whenSending: { kind: 'ask' } },
        variables: [],
      };
    default:
      return unrepresentable();
  }
}

/**
 * The sample suffix of a dynamic URL. Meta returns the whole example URL; keep
 * only what follows the fixed part. An example that doesn't start with it can't
 * be split reliably, so the sample is left empty for the editor to ask for.
 */
function urlSuffixSample(url: string, example: unknown): string {
  const raw = sampleText(Array.isArray(example) ? example[0] : example);
  const prefix = url.trimEnd().slice(0, -DYNAMIC_URL_SUFFIX.length);
  return prefix !== '' && raw.startsWith(prefix)
    ? raw.slice(prefix.length)
    : '';
}

function parseButton(
  raw: Obj,
  component: 'BUTTON' | 'CARD_BUTTON',
  ctx: ButtonContext,
): { button: ButtonSpec; variables: VariableSpec[] } {
  const type = upperEnum(raw.type);
  const text = str(raw.text);
  switch (type) {
    case 'QUICK_REPLY':
      return { button: { type, text }, variables: [] };
    case 'URL': {
      const url = str(raw.url);
      const urlType = isDynamicUrl(url) ? 'DYNAMIC' : 'STATIC';
      const suffix = urlSuffixSample(url, raw.example);
      return {
        button: { type, text, url, urlType },
        variables: variablesOf(url, component, () => suffix, ctx),
      };
    }
    case 'PHONE_NUMBER':
      return {
        button: { type, text, phoneNumber: str(raw.phone_number) },
        variables: [],
      };
    case 'COPY_CODE': {
      // `whenSending` is Schedura's own choice; Meta never sends it, so it stays unset.
      const example = sampleText(
        Array.isArray(raw.example) ? raw.example[0] : raw.example,
      );
      return { button: { type, example }, variables: [] };
    }
    case 'VOICE_CALL':
      return { button: { type, text, activeForDays: null }, variables: [] };
    case 'FLOW': {
      // Compile (§5.9) always sends flow_action NAVIGATE and no navigate_screen.
      // A Flow made otherwise in WhatsApp Manager stays read-only, or the first
      // edit would silently change how it opens.
      const action = upperEnum(raw.flow_action);
      if (
        (action !== '' && action !== 'NAVIGATE') ||
        (raw.navigate_screen !== undefined && raw.navigate_screen !== null)
      )
        return unrepresentable();
      const icon = upperEnum(raw.icon);
      return {
        button: {
          type,
          text,
          flowId: sampleText(raw.flow_id),
          flowName: str(raw.flow_name),
          icon: (FLOW_ICONS as readonly string[]).includes(icon)
            ? (icon as (typeof FLOW_ICONS)[number])
            : 'DEFAULT',
        },
        variables: [],
      };
    }
    case 'CATALOG':
      return { button: { type, text: 'View catalog' }, variables: [] };
    case 'MPM':
      return { button: { type, text: 'View items' }, variables: [] };
    default:
      // SPM, ORDER_DETAILS, OTP outside Authentication, anything new.
      return unrepresentable();
  }
}

function parseButtons(
  raws: Obj[],
  component: 'BUTTON' | 'CARD_BUTTON',
  cardIndex?: number,
): { buttons: ButtonSpec[]; variables: VariableSpec[] } {
  const buttons: ButtonSpec[] = [];
  const variables: VariableSpec[] = [];
  raws.forEach((raw, buttonIndex) => {
    const ctx: ButtonContext =
      cardIndex === undefined ? { buttonIndex } : { buttonIndex, cardIndex };
    const parsed = parseButton(raw, component, ctx);
    buttons.push(parsed.button);
    variables.push(...parsed.variables);
  });
  return { buttons, variables };
}

function parseCarousel(part: Obj): {
  cards: CardSpec[];
  variables: VariableSpec[];
} {
  if (!Array.isArray(part.cards) || part.cards.length === 0) unrepresentable();
  const cards: CardSpec[] = [];
  const variables: VariableSpec[] = [];
  part.cards.forEach((card: unknown, cardIndex: number) => {
    if (!isObj(card)) unrepresentable();
    const parts = partsOf(card.components, CARD_PARTS);

    const header = parts.get('HEADER');
    const format = upperEnum(header?.format);
    // A product card (format PRODUCT) or a headerless card is not ours.
    if (header === undefined || (format !== 'IMAGE' && format !== 'VIDEO'))
      unrepresentable();

    const bodyPart = parts.get('BODY');
    const body = bodyPart === undefined ? null : { text: str(bodyPart.text) };
    if (body !== null)
      variables.push(
        ...variablesOf(
          body.text,
          'CARD_BODY',
          textSamples(bodyPart?.example, 'body'),
          { cardIndex },
        ),
      );

    const raws = buttonList(parts.get('BUTTONS'));
    if (
      raws.some(
        (b) =>
          !(CARD_BUTTON_TYPES as readonly string[]).includes(upperEnum(b.type)),
      )
    )
      unrepresentable();
    const parsed = parseButtons(raws, 'CARD_BUTTON', cardIndex);
    variables.push(...parsed.variables);

    cards.push({
      header: {
        format,
        sample: metaSample(header.example),
        whenSending: 'template_file',
      },
      body,
      buttons: parsed.buttons,
    });
  });
  return { cards, variables };
}

function parameterFormatOf(
  raw: unknown,
  variables: VariableSpec[],
): ParameterFormat {
  const format = upperEnum(raw);
  if (format === 'POSITIONAL' || format === 'NAMED') return format;
  return variables.some((v) => !DIGITS.test(v.key)) ? 'NAMED' : 'POSITIONAL';
}

function ttlOf(input: MetaTemplateInput): number | null {
  const ttl = input.message_send_ttl_seconds;
  return typeof ttl === 'number' && Number.isFinite(ttl) ? ttl : null;
}

/** Which template type the parts describe; two type-making parts at once is unrepresentable. */
function typeOf(parts: Map<string, Obj>, buttonTypes: string[]): TemplateType {
  const found: TemplateType[] = [];
  if (parts.has('CAROUSEL')) found.push('CAROUSEL');
  if (parts.has('CALL_PERMISSION_REQUEST')) found.push('CALL_PERMISSION');
  if (buttonTypes.some((t) => t === 'CATALOG' || t === 'MPM'))
    found.push('CATALOG');
  if (buttonTypes.includes('FLOW')) found.push('FLOW');
  if (found.length > 1) unrepresentable();
  return found[0] ?? 'DEFAULT';
}

function parseStandard(
  input: MetaTemplateInput,
  category: TemplateCategory,
): TemplateSpec {
  const parts = partsOf(input.components, TEMPLATE_PARTS);
  const rawButtons = buttonList(parts.get('BUTTONS'));
  const buttonTypes = rawButtons.map((b) => upperEnum(b.type));
  const type = typeOf(parts, buttonTypes);
  if (!ALLOWED_TYPES[category].includes(type)) unrepresentable();

  const headerPart = parts.get('HEADER');
  const footerPart = parts.get('FOOTER');
  let catalog: TemplateSpec['catalog'] = null;
  if (type === 'CATALOG') {
    // Exactly one CATALOG/MPM button and nothing else. A catalogue message has
    // no header (the catalogue shows); a multi-product message a text one.
    if (rawButtons.length !== 1) unrepresentable();
    const format = buttonTypes[0] === 'MPM' ? 'MPM' : 'CATALOG';
    if (
      headerPart !== undefined &&
      (format === 'CATALOG' || upperEnum(headerPart.format) !== 'TEXT')
    )
      unrepresentable();
    catalog = { format };
  }
  if (type === 'CAROUSEL' && (headerPart || footerPart || rawButtons.length))
    unrepresentable();
  if (type === 'CALL_PERMISSION' && parts.has('BUTTONS')) unrepresentable();

  const { header, variables: headerVariables } = parseHeader(headerPart);
  const bodyPart = parts.get('BODY');
  const body = { text: str(bodyPart?.text) };
  const bodyVariables = variablesOf(
    body.text,
    'BODY',
    textSamples(bodyPart?.example, 'body'),
  );
  const { buttons, variables: buttonVariables } = parseButtons(
    rawButtons,
    'BUTTON',
  );
  const carouselPart = parts.get('CAROUSEL');
  const carousel =
    carouselPart === undefined ? null : parseCarousel(carouselPart);

  // Order: header, body, buttons, then each card's body and buttons.
  const variables = [
    ...headerVariables,
    ...bodyVariables,
    ...buttonVariables,
    ...(carousel?.variables ?? []),
  ];
  const footerText = str(footerPart?.text);

  return {
    version: 1,
    category,
    type,
    parameterFormat: parameterFormatOf(input.parameter_format, variables),
    header,
    body,
    footer: footerText === '' ? null : { text: footerText },
    buttons,
    variables,
    carousel: carousel === null ? null : { cards: carousel.cards },
    catalog,
    callPermission: type === 'CALL_PERMISSION',
    otp: null,
    // Marketing validity is Marketing-Messages-API only (§2.1 TTL): never ours.
    ttlSeconds: category === 'UTILITY' ? ttlOf(input) : null,
    categoryHintDismissedFor: null,
  };
}

/** A URL's query as decoded values. `decodeURIComponent`, not URLSearchParams: a raw `+` in a signature hash must stay `+`. */
function queryOf(url: string): Map<string, string[]> {
  const params = new Map<string, string[]>();
  const start = url.indexOf('?');
  if (start < 0) return params;
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  for (const pair of url
    .slice(start + 1)
    .split('#')[0]
    .split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    const key = decode(eq < 0 ? pair : pair.slice(0, eq));
    const value = decode(eq < 0 ? '' : pair.slice(eq + 1));
    params.set(key, [...(params.get(key) ?? []), value]);
  }
  return params;
}

function deliveryTypeOf(v: unknown): OtpSpec['deliveryType'] {
  const type = upperEnum(v);
  return type === 'ZERO_TAP' || type === 'ONE_TAP' ? type : 'COPY_CODE';
}

function supportedAppsOf(v: unknown): OtpSpec['supportedApps'] {
  if (!Array.isArray(v)) return [];
  return v.map((app: unknown) =>
    isObj(app)
      ? {
          packageName: str(app.package_name),
          signatureHash: str(app.signature_hash),
        }
      : unrepresentable(),
  );
}

/**
 * The OTP button, sent as `OTP` but returned by Meta as `URL` (§2.2). The URL
 * form carries `otp_type`, `package_name`, `signature_hash` and the autofill
 * text (`cta_display_name`) in its query.
 */
function parseOtpButton(
  raw: Obj,
): Pick<
  OtpSpec,
  'deliveryType' | 'supportedApps' | 'zeroTapTermsAccepted' | 'buttonText'
> {
  const type = upperEnum(raw.type);
  if (type === 'OTP') {
    const deliveryType = deliveryTypeOf(raw.otp_type);
    return {
      deliveryType,
      supportedApps: supportedAppsOf(raw.supported_apps),
      zeroTapTermsAccepted: raw.zero_tap_terms_accepted === true,
      buttonText:
        deliveryType === 'COPY_CODE'
          ? str(raw.text)
          : str(raw.autofill_text) || str(raw.text),
    };
  }
  if (type !== 'URL') unrepresentable();
  const query = queryOf(str(raw.url));
  const deliveryType = deliveryTypeOf(query.get('otp_type')?.[0]);
  const packages = query.get('package_name') ?? [];
  const hashes = query.get('signature_hash') ?? [];
  const supportedApps = Array.isArray(raw.supported_apps)
    ? supportedAppsOf(raw.supported_apps)
    : packages.map((packageName, i) => ({
        packageName,
        signatureHash: hashes[i] ?? '',
      }));
  return {
    deliveryType,
    supportedApps,
    // Meta creates a zero-tap template only once the terms were accepted.
    zeroTapTermsAccepted: deliveryType === 'ZERO_TAP',
    buttonText:
      deliveryType === 'COPY_CODE'
        ? str(raw.text)
        : str(raw.autofill_text) ||
          (query.get('cta_display_name')?.[0] ?? '') ||
          str(raw.text),
  };
}

function parseOtp(input: MetaTemplateInput): TemplateSpec {
  const parts = partsOf(input.components, OTP_PARTS);
  const buttons = buttonList(parts.get('BUTTONS'));
  if (buttons.length !== 1) unrepresentable();
  const minutes = parts.get('FOOTER')?.code_expiration_minutes;
  const parameterFormat = upperEnum(input.parameter_format);

  return {
    version: 1,
    category: 'AUTHENTICATION',
    type: 'OTP',
    parameterFormat: parameterFormat === 'NAMED' ? 'NAMED' : 'POSITIONAL',
    header: null,
    body: { text: '' }, // Meta's fixed text; not ours to edit
    footer: null,
    buttons: [],
    variables: [],
    carousel: null,
    catalog: null,
    callPermission: false,
    otp: {
      ...parseOtpButton(buttons[0]),
      addSecurityRecommendation:
        parts.get('BODY')?.add_security_recommendation === true,
      codeExpirationMinutes:
        typeof minutes === 'number' && Number.isFinite(minutes)
          ? minutes
          : null,
    },
    ttlSeconds: ttlOf(input),
    categoryHintDismissedFor: null,
  };
}

/**
 * Meta's components → our TemplateSpec (spec §5.9, inverse; §2.2). Never throws:
 * anything unrepresentable is `{ type: 'OTHER', spec: null }`.
 * Every `fillFrom` is `{ kind: 'ask' }`; keep the local choices with mergeLocalFields.
 */
export function parseComponents(input: MetaTemplateInput): ParsedTemplate {
  try {
    if (!isObj(input)) unrepresentable();
    const category = upperEnum(input.category) as TemplateCategory;
    if (!CATEGORIES.includes(category)) unrepresentable();
    const spec =
      category === 'AUTHENTICATION'
        ? parseOtp(input)
        : parseStandard(input, category);
    return { type: spec.type, spec };
  } catch {
    return { type: 'OTHER', spec: null };
  }
}

function sameVariable(a: VariableSpec, b: VariableSpec): boolean {
  return (
    a.component === b.component &&
    a.key === b.key &&
    a.buttonIndex === b.buttonIndex &&
    a.cardIndex === b.cardIndex
  );
}

/**
 * A library or upload sample is our own file and stays. A stored Meta URL is
 * signed and expires, and a missing one has nothing to keep: the fresh parse wins.
 */
function keptSample(
  previous: MediaRef | null,
  parsed: MediaRef | null,
): MediaRef | null {
  return previous !== null && previous.source !== 'meta' ? previous : parsed;
}

function mergeHeader(
  parsed: HeaderSpec | null,
  previous: HeaderSpec | null,
): HeaderSpec | null {
  if (parsed === null || previous === null || previous.format !== parsed.format)
    return parsed;
  if (parsed.format === 'LOCATION' && previous.format === 'LOCATION')
    return { ...parsed, whenSending: previous.whenSending };
  if (
    parsed.format !== 'TEXT' &&
    parsed.format !== 'LOCATION' &&
    previous.format !== 'TEXT' &&
    previous.format !== 'LOCATION'
  )
    return {
      ...parsed,
      whenSending: previous.whenSending,
      sample: keptSample(previous.sample, parsed.sample),
    };
  return parsed;
}

function mergeCards(
  parsed: TemplateSpec['carousel'],
  previous: TemplateSpec['carousel'],
): TemplateSpec['carousel'] {
  if (parsed === null || previous === null) return parsed;
  return {
    cards: parsed.cards.map((card, i) => {
      const before = previous.cards[i]?.header;
      if (before === undefined || before.format !== card.header.format)
        return card;
      return {
        ...card,
        header: {
          ...card.header,
          whenSending: before.whenSending,
          sample: keptSample(before.sample, card.header.sample),
        },
      };
    }),
  };
}

function mergeButtons(
  parsed: ButtonSpec[],
  previous: ButtonSpec[],
): ButtonSpec[] {
  // There is at most one COPY_CODE button (§2.1 BUTTONS_MAX).
  const before = previous.find(
    (b): b is Extract<ButtonSpec, { type: 'COPY_CODE' }> =>
      b.type === 'COPY_CODE',
  );
  if (before === undefined || before.whenSending === undefined) return parsed;
  const whenSending = before.whenSending;
  return parsed.map((b) =>
    b.type === 'COPY_CODE' ? { ...b, whenSending } : b,
  );
}

/**
 * Carries the Schedura-only choices of the stored spec onto a freshly parsed one
 * (Meta knows nothing of them): each variable's fill-from, the header's file
 * choice and sample (same format only), each card's, the copy-code choice and
 * the dismissed category hint. `previous === null` returns `parsed` unchanged.
 */
export function mergeLocalFields(
  parsed: TemplateSpec,
  previous: TemplateSpec | null,
): TemplateSpec {
  if (previous === null) return parsed;
  return {
    ...parsed,
    header: mergeHeader(parsed.header, previous.header),
    buttons: mergeButtons(parsed.buttons, previous.buttons),
    variables: parsed.variables.map((v) => {
      const before = previous.variables.find((p) => sameVariable(p, v));
      return before === undefined ? v : { ...v, fillFrom: before.fillFrom };
    }),
    carousel: mergeCards(parsed.carousel, previous.carousel),
    categoryHintDismissedFor: previous.categoryHintDismissedFor,
  };
}

// ---------------------------------------------------------------------------
// COMPILE: TemplateSpec → the body of Meta's create / edit call (spec §5.9).
//
// A faithful translation, not a validator: what the spec holds is what Meta is
// sent. The §6 rules (the rules module) block a bad spec before submit; compile
// never drops, renumbers or "fixes" anything — a NAMED carousel or OTP spec is
// compiled NAMED, as it is.
// ---------------------------------------------------------------------------

/** Meta upload handles of the sample media (§5.7), made at submit. Cards by 0-based index. */
export interface MediaHandles {
  header?: string;
  cards?: string[];
}

/** What `compileSpec` produces; the Graph client adds `name` and `language`. */
export interface MetaCreateBody {
  category: TemplateCategory;
  parameter_format: ParameterFormat;
  components: object[];
  message_send_ttl_seconds?: number;
}

/** The copy-code fallback of a one-tap or zero-tap OTP button: fixed (controller ruling). */
const OTP_COPY_CODE_TEXT = 'Copy code';

type SampleOf = (key: string) => string;

/** The review sample of one variable occurrence; '' when the spec has none. */
function samplesOf(
  variables: VariableSpec[],
  component: VariableComponent,
  ctx: ButtonContext = {},
): SampleOf {
  return (key) =>
    variables.find(
      (v) =>
        v.component === component &&
        v.key === key &&
        (v.buttonIndex ?? undefined) === ctx.buttonIndex &&
        (v.cardIndex ?? undefined) === ctx.cardIndex,
    )?.sample ?? '';
}

/**
 * Meta's `example` for a body or header text: one sample per variable. NAMED
 * samples go in the order the keys first appear (each carries its name);
 * POSITIONAL samples go in key order, because Meta maps `body_text[0][i]` to
 * `{{i+1}}` whatever order the text uses them in. No variables, no example: a
 * `variables` entry the text no longer holds is never sent.
 */
function textExample(
  text: string,
  component: VariableComponent,
  part: 'body' | 'header',
  format: ParameterFormat,
  sample: SampleOf,
): Obj | undefined {
  const keys = extractVariables(text, component);
  if (keys.length === 0) return undefined;
  if (format === 'NAMED')
    return {
      [`${part}_text_named_params`]: keys.map((key) => ({
        param_name: key,
        example: sample(key),
      })),
    };
  const samples = [...keys].sort((a, b) => Number(a) - Number(b)).map(sample);
  return part === 'body' ? { body_text: [samples] } : { header_text: samples };
}

function withExample(component: Obj, example: unknown): Obj {
  return example === undefined ? component : { ...component, example };
}

/** A media header's handle; none yet (not uploaded) → no example, Meta answers for it. */
function mediaHeader(format: string, handle: string | undefined): Obj {
  return withExample(
    { type: 'HEADER', format },
    handle === undefined ? undefined : { header_handle: [handle] },
  );
}

function compileHeader(
  header: HeaderSpec,
  handle: string | undefined,
  format: ParameterFormat,
  variables: VariableSpec[],
): Obj {
  switch (header.format) {
    case 'TEXT':
      return withExample(
        { type: 'HEADER', format: header.format, text: header.text },
        textExample(
          header.text,
          'HEADER',
          'header',
          format,
          samplesOf(variables, 'HEADER'),
        ),
      );
    case 'LOCATION':
      // The place is chosen when sending (§5.10); Meta's template holds no example.
      return { type: 'HEADER', format: header.format };
    default:
      return mediaHeader(header.format, handle);
  }
}

function compileBody(
  text: string,
  component: 'BODY' | 'CARD_BODY',
  format: ParameterFormat,
  sample: SampleOf,
): Obj {
  return withExample(
    { type: 'BODY', text },
    textExample(text, component, 'body', format, sample),
  );
}

/** One button in Meta's create shape. A URL's example is the suffix only (Meta's create docs). */
function compileButton(button: ButtonSpec, sample: SampleOf): Obj {
  switch (button.type) {
    case 'QUICK_REPLY':
    case 'CATALOG':
    case 'MPM':
    case 'SHARE_CONTACT':
      return { type: button.type, text: button.text };
    case 'VOICE_CALL':
      // `activeForDays` waits for live test L5 to name Meta's field (§5.9).
      return { type: button.type, text: button.text };
    case 'URL': {
      const keys = extractVariables(button.url, 'BUTTON');
      return withExample(
        { type: button.type, text: button.text, url: button.url },
        keys.length === 0 ? undefined : [sample(keys[0])],
      );
    }
    case 'PHONE_NUMBER':
      return {
        type: button.type,
        text: button.text,
        phone_number: button.phoneNumber,
      };
    case 'COPY_CODE':
      // `whenSending` is Schedura's own choice (§6.4): never sent to Meta.
      return { type: button.type, example: button.example };
    case 'FLOW':
      // Always NAVIGATE to the Flow's first screen; `navigate_screen` omitted (L6).
      return {
        type: button.type,
        text: button.text,
        flow_id: button.flowId,
        flow_action: 'NAVIGATE',
        icon: button.icon,
      };
  }
}

function compileButtons(
  buttons: ButtonSpec[],
  component: 'BUTTON' | 'CARD_BUTTON',
  variables: VariableSpec[],
  cardIndex?: number,
): Obj {
  return {
    type: 'BUTTONS',
    buttons: buttons.map((button, buttonIndex) =>
      compileButton(
        button,
        samplesOf(
          variables,
          component,
          cardIndex === undefined
            ? { buttonIndex }
            : { buttonIndex, cardIndex },
        ),
      ),
    ),
  };
}

function compileCard(
  card: CardSpec,
  cardIndex: number,
  handle: string | undefined,
  format: ParameterFormat,
  variables: VariableSpec[],
): Obj {
  const components: Obj[] = [mediaHeader(card.header.format, handle)];
  if (card.body !== null)
    components.push(
      compileBody(
        card.body.text,
        'CARD_BODY',
        format,
        samplesOf(variables, 'CARD_BODY', { cardIndex }),
      ),
    );
  if (card.buttons.length > 0)
    components.push(
      compileButtons(card.buttons, 'CARD_BUTTON', variables, cardIndex),
    );
  return { components };
}

/** Every type but OTP: HEADER, BODY, FOOTER, BUTTONS, CAROUSEL, CALL_PERMISSION_REQUEST, each when present. */
function compileStandard(spec: TemplateSpec, handles: MediaHandles): Obj[] {
  const format = spec.parameterFormat;
  const components: Obj[] = [];
  if (spec.header !== null)
    components.push(
      compileHeader(spec.header, handles.header, format, spec.variables),
    );
  components.push(
    compileBody(
      spec.body.text,
      'BODY',
      format,
      samplesOf(spec.variables, 'BODY'),
    ),
  );
  // An empty footer is no footer (parse reads it back as null).
  if (spec.footer !== null && spec.footer.text !== '')
    components.push({ type: 'FOOTER', text: spec.footer.text });
  if (spec.buttons.length > 0)
    components.push(compileButtons(spec.buttons, 'BUTTON', spec.variables));
  if (spec.carousel !== null)
    components.push({
      type: 'CAROUSEL',
      cards: spec.carousel.cards.map((card, cardIndex) =>
        compileCard(
          card,
          cardIndex,
          handles.cards?.[cardIndex],
          format,
          spec.variables,
        ),
      ),
    });
  if (spec.callPermission) components.push({ type: 'CALL_PERMISSION_REQUEST' });
  return components;
}

/**
 * The OTP button. COPY_CODE: `text` is the button's label. ONE_TAP / ZERO_TAP:
 * `text` is the fixed copy-code fallback and `buttonText` the autofill label.
 * An empty label means Meta's default, so the field is left out.
 */
function compileOtpButton(otp: OtpSpec): Obj {
  const label = otp.buttonText.trim() === '' ? undefined : otp.buttonText;
  if (otp.deliveryType === 'COPY_CODE')
    return { type: 'OTP', otp_type: otp.deliveryType, text: label };
  return {
    type: 'OTP',
    otp_type: otp.deliveryType,
    text: OTP_COPY_CODE_TEXT,
    autofill_text: label,
    supported_apps: otp.supportedApps.map((app) => ({
      package_name: app.packageName,
      signature_hash: app.signatureHash,
    })),
    ...(otp.deliveryType === 'ZERO_TAP'
      ? { zero_tap_terms_accepted: otp.zeroTapTermsAccepted }
      : {}),
  };
}

/** Authentication: Meta writes the text; we send the switches and the button. */
function compileOtp(spec: TemplateSpec): Obj[] {
  const otp = spec.otp;
  if (otp === null)
    throw new Error('compileSpec: an authentication template has no otp');
  const components: Obj[] = [
    {
      type: 'BODY',
      add_security_recommendation: otp.addSecurityRecommendation,
    },
  ];
  if (otp.codeExpirationMinutes !== null)
    components.push({
      type: 'FOOTER',
      code_expiration_minutes: otp.codeExpirationMinutes,
    });
  components.push({ type: 'BUTTONS', buttons: [compileOtpButton(otp)] });
  return components;
}

/** Copies the object without its `undefined` fields, so they are absent from the JSON and from `toEqual`'s eyes alike. */
function dropUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropUndefined);
  if (!isObj(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, dropUndefined(v)]),
  );
}

/**
 * TemplateSpec → Meta's create body (spec §5.9). Enums go as the spec holds them,
 * UPPERCASE. Marketing never carries a TTL (§2.1); Utility and Authentication do
 * when `ttlSeconds` is set. Pure: no I/O, the media handles come in `handles`.
 */
export function compileSpec(
  spec: TemplateSpec,
  handles: MediaHandles,
): MetaCreateBody {
  const components =
    spec.category === 'AUTHENTICATION'
      ? compileOtp(spec)
      : compileStandard(spec, handles);
  const body: MetaCreateBody = {
    category: spec.category,
    parameter_format: spec.parameterFormat,
    components: components.map((c) => dropUndefined(c) as Obj),
  };
  if (spec.category !== 'MARKETING' && spec.ttlSeconds !== null)
    body.message_send_ttl_seconds = spec.ttlSeconds;
  return body;
}

function emptyCard(): CardSpec {
  return {
    header: { format: 'IMAGE', sample: null, whenSending: 'template_file' },
    body: null,
    buttons: [],
  };
}

/**
 * A blank spec of a category and type: the server's twin of the builder's
 * `emptySpec` (FE `lib/spec-factory.ts`, ruling 12). Each call returns fresh
 * objects, safe to change.
 */
export function emptySpecFor(
  category: TemplateCategory,
  type: TemplateType,
): TemplateSpec {
  const spec: TemplateSpec = {
    version: 1,
    category,
    type,
    parameterFormat: 'POSITIONAL',
    header: null,
    body: { text: '' },
    footer: null,
    buttons: [],
    variables: [],
    carousel: null,
    catalog: null,
    callPermission: false,
    otp: null,
    ttlSeconds:
      category === 'AUTHENTICATION' ? TTL.AUTHENTICATION.default : null,
    categoryHintDismissedFor: null,
  };
  switch (type) {
    case 'CATALOG':
      return {
        ...spec,
        catalog: { format: 'CATALOG' },
        buttons: [{ type: 'CATALOG', text: 'View catalog' }],
      };
    case 'FLOW':
      return {
        ...spec,
        buttons: [
          { type: 'FLOW', text: '', flowId: '', flowName: '', icon: 'DEFAULT' },
        ],
      };
    case 'CALL_PERMISSION':
      return { ...spec, callPermission: true };
    case 'CAROUSEL':
      return { ...spec, carousel: { cards: [emptyCard(), emptyCard()] } };
    case 'OTP':
      return {
        ...spec,
        otp: {
          deliveryType: 'COPY_CODE',
          supportedApps: [],
          zeroTapTermsAccepted: false,
          addSecurityRecommendation: true,
          codeExpirationMinutes: 10,
          buttonText: 'Copy code',
        },
      };
    default:
      return spec;
  }
}
