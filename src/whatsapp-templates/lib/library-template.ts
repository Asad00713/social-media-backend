// Meta's template library (spec §5.13): one library item → our TemplateSpec,
// the two bubbles the browser draws, and the button inputs "use" needs; and
// the use body's button inputs → Meta's `library_template_button_inputs`.
//
// Hand-written: it maps Meta's library shape onto this product's own template
// contract. Shape per live test L14: every optional field may be missing, and
// anything unknown is dropped rather than refused.

import { buildPreview } from '../spec/whatsapp-template-preview';
import {
  emptySpecFor,
  extractVariables,
  upperEnum,
} from '../spec/whatsapp-template-spec';
import type { PreviewModel } from '../types/template-api.types';
import type {
  ButtonSpec,
  OtpSpec,
  TemplateSpec,
  VariableSpec,
} from '../types/template-spec.types';

export type LibraryCategory = 'UTILITY' | 'AUTHENTICATION';

export const LIBRARY_CATEGORIES: readonly LibraryCategory[] = [
  'UTILITY',
  'AUTHENTICATION',
];

/** One button of a library item, as Meta lists it. */
export interface MetaLibraryButton {
  type: string;
  text?: string;
  url?: string;
  phone_number?: string;
  otp_type?: string;
}

/** One item of `GET /message_template_library` (shape per L14). */
export interface MetaLibraryItem {
  name: string;
  language: string;
  category: string;
  topic?: string;
  usecase?: string;
  industry?: string[];
  header?: string;
  body: string;
  body_params?: string[];
  body_param_types?: string[];
  buttons?: MetaLibraryButton[];
}

/** A button the person must complete before "use": a website or a number. */
export type LibraryButtonInput =
  | { index: number; type: 'URL'; text: string; needs: 'url' }
  | { index: number; type: 'PHONE_NUMBER'; text: string; needs: 'phone' };

/** One card of the library browser (`GET /library` `items[]`). */
export interface LibraryListItem {
  name: string;
  category: LibraryCategory;
  /** Meta's topic enum (`ORDER_MANAGEMENT`…), passed through. */
  topic: string | null;
  usecase: string | null;
  language: string;
  /** Typed placeholders (`{{text}}`, `{{date}}`…) in place of the samples. */
  preview: PreviewModel;
  /** Meta's examples filled in (the hover state). */
  previewExamples: PreviewModel;
  /** For Customise: `POST /drafts` with it. */
  spec: TemplateSpec;
  buttonInputs: LibraryButtonInput[];
}

/** A button input of `POST /library/use`, as the FE sends it (reconcile #33). */
export type LibraryUseButtonInput =
  | {
      type: 'URL';
      /** The fixed part, without `{{1}}`. */
      url: { baseUrl: string; urlSuffixExample: string | null };
    }
  | { type: 'PHONE_NUMBER'; phoneNumber: string };

/** Meta's `library_template_button_inputs[]`. */
export type MetaLibraryButtonInput =
  | {
      type: 'URL';
      url: { base_url: string; url_suffix_example?: string };
    }
  | { type: 'PHONE_NUMBER'; phone_number: string };

/** Meta's one dynamic URL suffix. */
const URL_SUFFIX = '{{1}}';

const DIGITS = /^\d+$/;

/** The passcode delivery types our OTP spec knows. */
const OTP_TYPES: readonly OtpSpec['deliveryType'][] = [
  'COPY_CODE',
  'ONE_TAP',
  'ZERO_TAP',
];

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function optString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function stringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.map((x: unknown) =>
    typeof x === 'string' ? x : typeof x === 'number' ? String(x) : '',
  );
}

/**
 * One raw element of Meta's `data[]` as a library item, or null when it has
 * no name or category (nothing to show or use). Optional fields Meta left out
 * stay out; a wrong-typed one is dropped.
 */
export function readLibraryItem(raw: unknown): MetaLibraryItem | null {
  if (!isObj(raw)) return null;
  const name = optString(raw.name);
  const category = optString(raw.category);
  if (name === undefined || category === undefined) return null;

  const buttons = Array.isArray(raw.buttons)
    ? raw.buttons
        .filter(isObj)
        .filter((b) => typeof b.type === 'string')
        .map(
          (b): MetaLibraryButton => ({
            type: String(b.type),
            ...(typeof b.text === 'string' && { text: b.text }),
            ...(typeof b.url === 'string' && { url: b.url }),
            ...(typeof b.phone_number === 'string' && {
              phone_number: b.phone_number,
            }),
            ...(typeof b.otp_type === 'string' && { otp_type: b.otp_type }),
          }),
        )
    : undefined;
  const topic = optString(raw.topic);
  const usecase = optString(raw.usecase);
  const industry = stringList(raw.industry);
  const header = optString(raw.header);
  const bodyParams = stringList(raw.body_params);
  const bodyParamTypes = stringList(raw.body_param_types);

  return {
    name,
    language: typeof raw.language === 'string' ? raw.language : '',
    category,
    ...(topic !== undefined && { topic }),
    ...(usecase !== undefined && { usecase }),
    ...(industry !== undefined && { industry }),
    ...(header !== undefined && { header }),
    body: typeof raw.body === 'string' ? raw.body : '',
    ...(bodyParams !== undefined && { body_params: bodyParams }),
    ...(bodyParamTypes !== undefined && { body_param_types: bodyParamTypes }),
    ...(buttons !== undefined && { buttons }),
  };
}

/** The category we file a library item under. */
export function libraryCategoryOf(item: MetaLibraryItem): LibraryCategory {
  return upperEnum(item.category) === 'AUTHENTICATION'
    ? 'AUTHENTICATION'
    : 'UTILITY';
}

/** The buttons our spec can hold, in Meta's order; any other kind is dropped. */
function specButtons(item: MetaLibraryItem): ButtonSpec[] {
  const out: ButtonSpec[] = [];
  for (const b of item.buttons ?? []) {
    const text = b.text ?? '';
    switch (upperEnum(b.type)) {
      case 'QUICK_REPLY':
        out.push({ type: 'QUICK_REPLY', text });
        break;
      case 'URL': {
        const url = b.url ?? '';
        out.push({
          type: 'URL',
          text,
          url,
          urlType: url.trimEnd().endsWith(URL_SUFFIX) ? 'DYNAMIC' : 'STATIC',
        });
        break;
      }
      case 'PHONE_NUMBER':
        out.push({
          type: 'PHONE_NUMBER',
          text,
          phoneNumber: b.phone_number ?? '',
        });
        break;
    }
  }
  return out;
}

function variable(
  component: VariableSpec['component'],
  key: string,
  sample: string,
  buttonIndex?: number,
): VariableSpec {
  return {
    component,
    key,
    ...(buttonIndex !== undefined && { buttonIndex }),
    sample,
    fillFrom: { kind: 'ask' },
  };
}

/** The positional parameter at `key` ('1' → index 0), or ''. */
function positional(list: string[] | undefined, key: string): string {
  return DIGITS.test(key) ? (list?.[Number(key) - 1] ?? '') : '';
}

function otpSpec(item: MetaLibraryItem): TemplateSpec {
  const spec = emptySpecFor('AUTHENTICATION', 'OTP');
  const button = (item.buttons ?? []).find(
    (b) => upperEnum(b.type) === 'OTP' || b.otp_type !== undefined,
  );
  const otpType = upperEnum(button?.otp_type) as OtpSpec['deliveryType'];
  const otp = spec.otp as OtpSpec;
  return {
    ...spec,
    otp: {
      ...otp,
      deliveryType: OTP_TYPES.includes(otpType) ? otpType : otp.deliveryType,
      buttonText: optString(button?.text) ?? otp.buttonText,
    },
  };
}

/**
 * A library item as our spec (for Customise and the previews). UTILITY →
 * DEFAULT: Meta's text header, body and buttons; positional variables with
 * `body_params` as their samples, each filled by asking. AUTHENTICATION →
 * the empty OTP spec with the item's passcode type.
 */
export function libraryItemToSpec(item: MetaLibraryItem): TemplateSpec {
  if (libraryCategoryOf(item) === 'AUTHENTICATION') return otpSpec(item);

  const headerText = item.header ?? '';
  const buttons = specButtons(item);
  const variables: VariableSpec[] = [
    ...(headerText === ''
      ? []
      : extractVariables(headerText, 'HEADER').map((k) =>
          variable('HEADER', k, ''),
        )),
    ...extractVariables(item.body, 'BODY').map((k) =>
      variable('BODY', k, positional(item.body_params, k)),
    ),
    ...buttons.flatMap((b, i) =>
      b.type === 'URL'
        ? extractVariables(b.url, 'BUTTON', { buttonIndex: i }).map((k) =>
            variable('BUTTON', k, '', i),
          )
        : [],
    ),
  ];

  return {
    ...emptySpecFor('UTILITY', 'DEFAULT'),
    parameterFormat: variables.some((v) => !DIGITS.test(v.key))
      ? 'NAMED'
      : 'POSITIONAL',
    header: headerText === '' ? null : { format: 'TEXT', text: headerText },
    body: { text: item.body },
    buttons,
    variables,
  };
}

/**
 * The spec with each body sample replaced by its typed placeholder
 * (`{{text}}`, `{{date}}`…). `buildPreview` keeps an empty sample as the
 * literal `{{key}}` chip, so the placeholder goes in as the sample text.
 */
function withTypedSamples(
  spec: TemplateSpec,
  item: MetaLibraryItem,
): TemplateSpec {
  return {
    ...spec,
    variables: spec.variables.map((v) => {
      if (v.component !== 'BODY') return v;
      const type = positional(item.body_param_types, v.key).trim();
      return type === ''
        ? { ...v, sample: '' }
        : { ...v, sample: `{{${type.toLowerCase()}}}` };
    }),
  };
}

/** The URL and phone buttons the person completes before "use". */
function buttonInputsOf(spec: TemplateSpec): LibraryButtonInput[] {
  const out: LibraryButtonInput[] = [];
  spec.buttons.forEach((b, index) => {
    if (b.type === 'URL')
      out.push({ index, type: 'URL', text: b.text, needs: 'url' });
    else if (b.type === 'PHONE_NUMBER')
      out.push({ index, type: 'PHONE_NUMBER', text: b.text, needs: 'phone' });
  });
  return out;
}

/** One card of `GET /library`. */
export function libraryListItem(item: MetaLibraryItem): LibraryListItem {
  const spec = libraryItemToSpec(item);
  return {
    name: item.name,
    category: libraryCategoryOf(item),
    topic: item.topic ?? null,
    usecase: item.usecase ?? null,
    language: item.language,
    preview: buildPreview(withTypedSamples(spec, item), [], new Map()),
    previewExamples: buildPreview(spec, [], new Map()),
    spec,
    buttonInputs: buttonInputsOf(spec),
  };
}

/**
 * The use body's button inputs as Meta takes them (reconcile #33). A URL
 * with a suffix example becomes `base_url` + `{{1}}`, and Meta's example is
 * the whole URL (`base_url` + the suffix); without one it stays static.
 */
export function toMetaButtonInputs(
  inputs: readonly LibraryUseButtonInput[],
): MetaLibraryButtonInput[] {
  return inputs.map((input): MetaLibraryButtonInput => {
    if (input.type === 'PHONE_NUMBER')
      return { type: 'PHONE_NUMBER', phone_number: input.phoneNumber };
    const { baseUrl, urlSuffixExample } = input.url;
    return urlSuffixExample === null || urlSuffixExample === ''
      ? { type: 'URL', url: { base_url: baseUrl } }
      : {
          type: 'URL',
          url: {
            base_url: `${baseUrl}${URL_SUFFIX}`,
            url_suffix_example: `${baseUrl}${urlSuffixExample}`,
          },
        };
  });
}
