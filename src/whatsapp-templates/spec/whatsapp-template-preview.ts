// Server-side bubble model of a WhatsApp template: spec §4 `PreviewModel`, computed from the spec.
//
// Hand-written: it is this product's own spec -> bubble mapping, which no package knows about.
// It MUST give the same model as the frontend's `previewFromSpec` (src/features/whatsapp-templates/lib/
// preview-from-spec.ts) in Samples mode, so the bubble on a Library card equals the one the detail draws.
// Change both together.
//
// Never throws. A template we can't represent (`spec === null`) is drawn from Meta's raw components.

import type {
  ButtonSpec,
  CardSpec,
  HeaderSpec,
  MediaRef,
  TemplateSpec,
  VariableSpec,
} from '../types/template-spec.types';
import type { PreviewModel } from '../types/template-api.types';
import { upperEnum } from './whatsapp-template-spec';

/** A saved place as the preview needs it (the location header's name and address). */
export interface SavedPlaceRef {
  name: string;
  address: string;
}

type PreviewButton = PreviewModel['buttons'][number];
type PreviewCard = NonNullable<PreviewModel['cards']>[number];
type Obj = Record<string, unknown>;

/** The code an OTP preview shows. */
const OTP_SAMPLE_CODE = '123456';

/** Meta draws these labels itself; the spec's `text` (if any) is not what the person sees. */
const FIXED_LABEL: Partial<Record<ButtonSpec['type'], string>> = {
  COPY_CODE: 'Copy offer code',
  CATALOG: 'View catalog',
  MPM: 'View items',
};

const TOKEN = /\{\{([A-Za-z0-9_]+)\}\}/g;

/**
 * Swaps each `{{key}}` of one component for its sample. An empty or missing
 * sample leaves the `{{key}}` token. `cardIndex` narrows CARD_* variables to one card.
 */
export function substituteSamples(
  text: string,
  vars: VariableSpec[],
  component: VariableSpec['component'],
  ctx?: { cardIndex?: number },
): string {
  const cardIndex = ctx?.cardIndex;
  return text.replace(TOKEN, (token, key: string) => {
    const v = vars.find(
      (x) =>
        x.component === component &&
        x.key === key &&
        (cardIndex === undefined || x.cardIndex === cardIndex),
    );
    return v?.sample ? v.sample : token;
  });
}

/**
 * Spec -> bubble. `places` is keyed by saved-place id (for a location header set to a place).
 * With `spec === null` (an OTHER template) the bubble comes from Meta's raw `components`.
 */
export function buildPreview(
  spec: TemplateSpec | null,
  components: unknown[],
  places: Map<string, SavedPlaceRef>,
): PreviewModel {
  if (!spec) return previewFromComponents(components);
  if (spec.type === 'OTP') return otpPreview(spec);

  return {
    header: headerPreview(spec.header, places, (text) =>
      substituteSamples(text, spec.variables, 'HEADER'),
    ),
    body: substituteSamples(spec.body.text, spec.variables, 'BODY'),
    footer: spec.footer?.text ?? null,
    buttons: spec.buttons.map(buttonPreview),
    cards:
      spec.type === 'CAROUSEL' && spec.carousel
        ? spec.carousel.cards.map((card, i) =>
            cardPreview(card, (text) =>
              substituteSamples(text, spec.variables, 'CARD_BODY', {
                cardIndex: i,
              }),
            ),
          )
        : null,
    callPermission: spec.callPermission,
  };
}

/** Meta's fixed authentication text: the code, the optional security line, the optional expiry footer. */
function otpPreview(spec: TemplateSpec): PreviewModel {
  const otp = spec.otp;
  const security = otp?.addSecurityRecommendation
    ? ' For your security, do not share this code.'
    : '';
  const minutes = otp?.codeExpirationMinutes;
  return {
    header: null,
    body: `${OTP_SAMPLE_CODE} is your verification code.${security}`,
    footer: minutes != null ? `This code expires in ${minutes} minutes.` : null,
    buttons: otp ? [{ type: 'COPY_CODE', text: otp.buttonText }] : [],
    cards: null,
    callPermission: false,
  };
}

function headerPreview(
  header: HeaderSpec | null,
  places: Map<string, SavedPlaceRef>,
  fillText: (text: string) => string,
): PreviewModel['header'] {
  if (!header) return null;
  switch (header.format) {
    case 'TEXT':
      return { kind: 'text', text: fillText(header.text) };
    case 'IMAGE':
      return { kind: 'image', url: header.sample?.url ?? null };
    case 'VIDEO':
      return { kind: 'video', url: header.sample?.url ?? null };
    case 'DOCUMENT':
      // `name` is left out (not null) when the sample has none, like the frontend's `name?: string`.
      return {
        kind: 'document',
        url: header.sample?.url ?? null,
        name: fileName(header.sample),
      };
    case 'LOCATION': {
      const when = header.whenSending;
      const place =
        when.kind === 'place' ? places.get(when.placeId) : undefined;
      return {
        kind: 'location',
        name: place?.name ?? null,
        address: place?.address ?? null,
      };
    }
  }
}

function cardPreview(
  card: CardSpec,
  fillBody: (text: string) => string,
): PreviewCard {
  return {
    header: {
      kind: card.header.format === 'VIDEO' ? 'video' : 'image',
      url: card.header.sample?.url ?? null,
    },
    body: card.body ? fillBody(card.body.text) : null,
    buttons: card.buttons.map(buttonPreview),
  };
}

function buttonPreview(button: ButtonSpec): PreviewButton {
  return {
    type: button.type,
    text: FIXED_LABEL[button.type] ?? ('text' in button ? button.text : ''),
  };
}

/** A synced sample known only by Meta's URL has no file name. */
function fileName(sample: MediaRef | null): string | undefined {
  return sample && 'name' in sample ? sample.name : undefined;
}

// ---- spec === null: draw from Meta's raw components (read-only templates) ----

const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const textOf = (v: unknown): string => (typeof v === 'string' ? v : '');

function previewFromComponents(components: unknown[]): PreviewModel {
  const parts = (Array.isArray(components) ? components : []).filter(isObj);
  const part = (type: string): Obj | undefined =>
    parts.find((p) => upperEnum(p.type) === type);

  const buttons = part('BUTTONS')?.buttons;
  return {
    header: rawHeader(part('HEADER')),
    body: textOf(part('BODY')?.text),
    footer: textOf(part('FOOTER')?.text) || null,
    buttons: (Array.isArray(buttons) ? buttons : [])
      .filter(isObj)
      .map(rawButton),
    cards: null,
    callPermission: false,
  };
}

function rawHeader(header: Obj | undefined): PreviewModel['header'] {
  if (!header) return null;
  switch (upperEnum(header.format)) {
    case 'TEXT':
      return { kind: 'text', text: textOf(header.text) };
    case 'IMAGE':
      return { kind: 'image', url: rawUrl(header) };
    case 'VIDEO':
      return { kind: 'video', url: rawUrl(header) };
    case 'DOCUMENT':
      return { kind: 'document', url: rawUrl(header), name: undefined };
    case 'LOCATION':
      return { kind: 'location', name: null, address: null };
    default:
      return null; // a header format we don't draw (e.g. PRODUCT)
  }
}

/** The sample file Meta returns for a media header, if it sent one. */
function rawUrl(header: Obj): string | null {
  const handle = isObj(header.example) ? header.example.header_handle : null;
  return Array.isArray(handle) && typeof handle[0] === 'string'
    ? handle[0]
    : null;
}

function rawButton(button: Obj): PreviewButton {
  // Meta's own type strings (SPM, ORDER_DETAILS …) can fall outside our ButtonSpec['type'] list.
  const type = upperEnum(button.type) as ButtonSpec['type'];
  return { type, text: FIXED_LABEL[type] ?? textOf(button.text) };
}
