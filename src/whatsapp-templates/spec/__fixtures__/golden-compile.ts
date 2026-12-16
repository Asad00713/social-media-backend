// Golden COMPILE fixtures of the WhatsApp templates module (spec §5.9): one per
// builder frame example (C1, C1c–C1f, C2 both formats, C3–C9, C9 in all three
// delivery types), plus a NAMED C1 and a dynamic-URL C1.
//
// `spec` is what the builder saves, Schedura-only choices included (fill-from,
// "when sending", library samples, Flow names). `expected` is the exact body
// `compileSpec(spec, handles)` must send to Meta: UPPERCASE enums, the OTP button
// as `OTP`, media samples as upload handles, a dynamic URL's example as the
// suffix only. That is Meta's CREATE shape; BE-1's `golden-templates.ts` holds
// the GET shape (OTP as `URL`, whole-URL examples), which is the parse side.
//
// Texts are copied from the frames (FigmaWithClaude/wa-templates-skeleton/build.js),
// business "Daybreak Coffee". Made up here: handles, Flow ids, library items.

import type {
  ButtonSpec,
  HeaderSpec,
  MediaRef,
  TemplateSpec,
  VariableSpec,
} from '../../types/template-spec.types';
import type { MediaHandles, MetaCreateBody } from '../whatsapp-template-spec';

export interface GoldenCompileCase {
  id: string;
  spec: TemplateSpec;
  handles: MediaHandles;
  expected: MetaCreateBody;
}

const SHOP_FOOTER = 'Daybreak Coffee · Elm St';
const MKT_HEADER = 'The weekend box is back';
const MKT_BODY =
  'Hi {{1}}, the weekend pastry box is back. Use code {{2}} for 10% off this week.';
const MKT_BODY_NAMED =
  'Hi {{first_name}}, the weekend pastry box is back. Use code {{code}} for 10% off this week.';
const MKT_FOOTER = 'Reply STOP to opt out';
const LATTE_BODY =
  'Hi {{1}}, watch how we pour the maple oat latte. Order one before 11 for a free extra shot.';
const RECEIPT_BODY =
  'Hi {{1}}, here’s the receipt for your order {{2}}. Thanks for coming in!';
const PICKUP_BODY =
  'Hi {{1}}, your order is ready for pickup here. Show this message at the counter.';
const UTIL_HEADER = 'Your order is confirmed';
const UTIL_BODY =
  'Hi {{1}}, thanks for your order {{2}}. We’ll message you when it’s ready for pickup.';
const CATALOG_BODY = 'Fresh beans every Saturday. Browse this week’s roasts.';
const MPM_HEADER = 'This week’s roasts';
const C3_BODY = 'Book a table for this weekend in a few taps.';
const C4_BODY = 'We’d like to call you about your catering order.';
const C5_BODY = 'Three new drinks this week. Swipe to see them.';
const C7_BODY = 'Tell us how your order went. It takes 30 seconds.';
const C8_BODY = 'Can we call you to confirm your delivery time?';
const APP = { packageName: 'co.daybreak.app', signatureHash: 'K8a/AZ3cl2r' };

/** The fields a spec leaves at their defaults unless its type uses them. */
const NONE: Omit<
  TemplateSpec,
  'category' | 'type' | 'parameterFormat' | 'body'
> = {
  version: 1,
  header: null,
  footer: null,
  buttons: [],
  variables: [],
  carousel: null,
  catalog: null,
  callPermission: false,
  otp: null,
  ttlSeconds: null,
  categoryHintDismissedFor: null,
};

function librarySample(name: string, mimeType: string): MediaRef {
  return {
    source: 'library',
    mediaItemId: `media-${name}`,
    url: `https://cdn.daybreak.co/library/${name}`,
    name,
    mimeType,
    sizeBytes: 420_000,
    folderName: null,
  };
}

function bodyVar(
  key: string,
  sample: string,
  fillFrom: VariableSpec['fillFrom'] = { kind: 'ask' },
): VariableSpec {
  return { component: 'BODY', key, sample, fillFrom };
}

// Sara comes from the contact: a Schedura-only choice compile never sends.
const MKT_VARIABLES: VariableSpec[] = [
  bodyVar('1', 'Sara', { kind: 'contact.first_name' }),
  bodyVar('2', 'BOX10'),
];
const MKT_BODY_META = {
  type: 'BODY',
  text: MKT_BODY,
  example: { body_text: [['Sara', 'BOX10']] },
};
const ORDER_NOW: ButtonSpec = {
  type: 'URL',
  text: 'Order now',
  url: 'https://daybreak.co/box',
  urlType: 'STATIC',
};
const ORDER_NOW_META = {
  type: 'URL',
  text: 'Order now',
  url: 'https://daybreak.co/box',
};
const C1_BUTTONS: ButtonSpec[] = [
  { type: 'QUICK_REPLY', text: 'Remind me Saturday' },
  ORDER_NOW,
  { type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: '+15550134' },
];
const C1_BUTTONS_META = {
  type: 'BUTTONS',
  buttons: [
    { type: 'QUICK_REPLY', text: 'Remind me Saturday' },
    ORDER_NOW_META,
    { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+15550134' },
  ],
};

const C1: GoldenCompileCase = {
  id: 'C1',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: { format: 'TEXT', text: MKT_HEADER },
    body: { text: MKT_BODY },
    footer: { text: MKT_FOOTER },
    buttons: C1_BUTTONS,
    variables: MKT_VARIABLES,
    categoryHintDismissedFor: null,
  },
  handles: {},
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'TEXT', text: MKT_HEADER },
      MKT_BODY_META,
      { type: 'FOOTER', text: MKT_FOOTER },
      C1_BUTTONS_META,
    ],
  },
};

const C1_NAMED: GoldenCompileCase = {
  id: 'C1-named',
  spec: {
    ...C1.spec,
    parameterFormat: 'NAMED',
    body: { text: MKT_BODY_NAMED },
    variables: [
      bodyVar('first_name', 'Sara', { kind: 'contact.first_name' }),
      bodyVar('code', 'BOX10'),
    ],
  },
  handles: {},
  expected: {
    category: 'MARKETING',
    parameter_format: 'NAMED',
    components: [
      { type: 'HEADER', format: 'TEXT', text: MKT_HEADER },
      {
        type: 'BODY',
        text: MKT_BODY_NAMED,
        example: {
          body_text_named_params: [
            { param_name: 'first_name', example: 'Sara' },
            { param_name: 'code', example: 'BOX10' },
          ],
        },
      },
      { type: 'FOOTER', text: MKT_FOOTER },
      C1_BUTTONS_META,
    ],
  },
};

function mediaHeader(
  format: 'IMAGE' | 'VIDEO' | 'DOCUMENT',
  sample: MediaRef,
  whenSending: 'template_file' | 'ask',
): HeaderSpec {
  return { format, sample, whenSending };
}

const C1c: GoldenCompileCase = {
  id: 'C1c',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: mediaHeader(
      'IMAGE',
      librarySample('weekend-box.jpg', 'image/jpeg'),
      'template_file',
    ),
    body: { text: MKT_BODY },
    footer: { text: MKT_FOOTER },
    buttons: [ORDER_NOW],
    variables: MKT_VARIABLES,
  },
  handles: { header: 'h-img' },
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      {
        type: 'HEADER',
        format: 'IMAGE',
        example: { header_handle: ['h-img'] },
      },
      MKT_BODY_META,
      { type: 'FOOTER', text: MKT_FOOTER },
      { type: 'BUTTONS', buttons: [ORDER_NOW_META] },
    ],
  },
};

const C1d: GoldenCompileCase = {
  id: 'C1d',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: mediaHeader(
      'VIDEO',
      {
        source: 'upload',
        r2Key: 'wa-samples/latte-art.mp4',
        url: 'https://cdn.daybreak.co/uploads/latte-art.mp4',
        name: 'latte-art.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 4_200_000,
        durationSec: 12,
      },
      'ask',
    ),
    body: { text: LATTE_BODY },
    footer: { text: MKT_FOOTER },
    buttons: [ORDER_NOW],
    variables: [bodyVar('1', 'Sara', { kind: 'contact.first_name' })],
  },
  handles: { header: 'h-vid' },
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      {
        type: 'HEADER',
        format: 'VIDEO',
        example: { header_handle: ['h-vid'] },
      },
      { type: 'BODY', text: LATTE_BODY, example: { body_text: [['Sara']] } },
      { type: 'FOOTER', text: MKT_FOOTER },
      { type: 'BUTTONS', buttons: [ORDER_NOW_META] },
    ],
  },
};

// The frame's "Ask when sending" is a local choice: the template still needs a sample.
const C1e: GoldenCompileCase = {
  id: 'C1e',
  spec: {
    ...NONE,
    category: 'UTILITY',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: mediaHeader(
      'DOCUMENT',
      librarySample('receipt-1042.pdf', 'application/pdf'),
      'ask',
    ),
    body: { text: RECEIPT_BODY },
    footer: { text: SHOP_FOOTER },
    variables: [bodyVar('1', 'Sara'), bodyVar('2', '#1042')],
  },
  handles: { header: 'h-doc' },
  expected: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    components: [
      {
        type: 'HEADER',
        format: 'DOCUMENT',
        example: { header_handle: ['h-doc'] },
      },
      {
        type: 'BODY',
        text: RECEIPT_BODY,
        example: { body_text: [['Sara', '#1042']] },
      },
      { type: 'FOOTER', text: SHOP_FOOTER },
    ],
  },
};

const C1f: GoldenCompileCase = {
  id: 'C1f',
  spec: {
    ...NONE,
    category: 'UTILITY',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: {
      format: 'LOCATION',
      whenSending: { kind: 'place', placeId: 'place-elm-st' },
    },
    body: { text: PICKUP_BODY },
    footer: { text: SHOP_FOOTER },
    buttons: [{ type: 'QUICK_REPLY', text: 'On my way' }],
    variables: [bodyVar('1', 'Sara')],
  },
  handles: {},
  expected: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'LOCATION' },
      { type: 'BODY', text: PICKUP_BODY, example: { body_text: [['Sara']] } },
      { type: 'FOOTER', text: SHOP_FOOTER },
      {
        type: 'BUTTONS',
        buttons: [{ type: 'QUICK_REPLY', text: 'On my way' }],
      },
    ],
  },
};

const DYNAMIC_URL = 'https://daybreak.co/o/{{1}}';
const C1_DYN: GoldenCompileCase = {
  id: 'C1-dyn',
  spec: {
    ...C1.spec,
    buttons: [
      C1_BUTTONS[0],
      { type: 'URL', text: 'Order now', url: DYNAMIC_URL, urlType: 'DYNAMIC' },
      C1_BUTTONS[2],
    ],
    variables: [
      ...MKT_VARIABLES,
      {
        component: 'BUTTON',
        key: '1',
        buttonIndex: 1,
        sample: '1042',
        fillFrom: { kind: 'ask' },
      },
    ],
  },
  handles: {},
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'TEXT', text: MKT_HEADER },
      MKT_BODY_META,
      { type: 'FOOTER', text: MKT_FOOTER },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Remind me Saturday' },
          {
            type: 'URL',
            text: 'Order now',
            url: DYNAMIC_URL,
            example: ['1042'],
          },
          { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+15550134' },
        ],
      },
    ],
  },
};

const C2: GoldenCompileCase = {
  id: 'C2',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'CATALOG',
    parameterFormat: 'POSITIONAL',
    body: { text: CATALOG_BODY },
    footer: { text: SHOP_FOOTER },
    buttons: [{ type: 'CATALOG', text: 'View catalog' }],
    catalog: { format: 'CATALOG' },
  },
  handles: {},
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: CATALOG_BODY },
      { type: 'FOOTER', text: SHOP_FOOTER },
      {
        type: 'BUTTONS',
        buttons: [{ type: 'CATALOG', text: 'View catalog' }],
      },
    ],
  },
};

const C2_MPM: GoldenCompileCase = {
  id: 'C2-mpm',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'CATALOG',
    parameterFormat: 'POSITIONAL',
    header: { format: 'TEXT', text: MPM_HEADER },
    body: { text: CATALOG_BODY },
    buttons: [{ type: 'MPM', text: 'View items' }],
    catalog: { format: 'MPM' },
  },
  handles: {},
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'TEXT', text: MPM_HEADER },
      { type: 'BODY', text: CATALOG_BODY },
      { type: 'BUTTONS', buttons: [{ type: 'MPM', text: 'View items' }] },
    ],
  },
};

const C3: GoldenCompileCase = {
  id: 'C3',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'FLOW',
    parameterFormat: 'POSITIONAL',
    body: { text: C3_BODY },
    footer: { text: SHOP_FOOTER },
    buttons: [
      {
        type: 'FLOW',
        text: 'Book a table',
        flowId: 'flow-1',
        flowName: 'Table booking',
        icon: 'DEFAULT',
      },
    ],
  },
  handles: {},
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: C3_BODY },
      { type: 'FOOTER', text: SHOP_FOOTER },
      {
        type: 'BUTTONS',
        buttons: [
          {
            type: 'FLOW',
            text: 'Book a table',
            flow_id: 'flow-1',
            flow_action: 'NAVIGATE',
            icon: 'DEFAULT',
          },
        ],
      },
    ],
  },
};

const C4: GoldenCompileCase = {
  id: 'C4',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'CALL_PERMISSION',
    parameterFormat: 'POSITIONAL',
    body: { text: C4_BODY },
    footer: { text: SHOP_FOOTER },
    callPermission: true,
  },
  handles: {},
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: C4_BODY },
      { type: 'FOOTER', text: SHOP_FOOTER },
      { type: 'CALL_PERMISSION_REQUEST' },
    ],
  },
};

const ORDER_CARD: ButtonSpec = {
  type: 'URL',
  text: 'Order',
  url: 'https://daybreak.co/menu',
  urlType: 'STATIC',
};
const ORDER_CARD_META = {
  type: 'BUTTONS',
  buttons: [{ type: 'URL', text: 'Order', url: 'https://daybreak.co/menu' }],
};
const C5: GoldenCompileCase = {
  id: 'C5',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'CAROUSEL',
    parameterFormat: 'POSITIONAL',
    body: { text: C5_BODY },
    carousel: {
      cards: [
        {
          header: {
            format: 'IMAGE',
            sample: librarySample('maple-latte.jpg', 'image/jpeg'),
            whenSending: 'template_file',
          },
          body: { text: 'Maple oat latte' },
          buttons: [ORDER_CARD],
        },
        {
          header: {
            format: 'IMAGE',
            sample: librarySample('iced-chai.jpg', 'image/jpeg'),
            whenSending: 'ask',
          },
          body: { text: 'Iced chai' },
          buttons: [ORDER_CARD],
        },
      ],
    },
  },
  handles: { cards: ['h-c0', 'h-c1'] },
  expected: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: C5_BODY },
      {
        type: 'CAROUSEL',
        cards: [
          {
            components: [
              {
                type: 'HEADER',
                format: 'IMAGE',
                example: { header_handle: ['h-c0'] },
              },
              { type: 'BODY', text: 'Maple oat latte' },
              ORDER_CARD_META,
            ],
          },
          {
            components: [
              {
                type: 'HEADER',
                format: 'IMAGE',
                example: { header_handle: ['h-c1'] },
              },
              { type: 'BODY', text: 'Iced chai' },
              ORDER_CARD_META,
            ],
          },
        ],
      },
    ],
  },
};

const C6: GoldenCompileCase = {
  id: 'C6',
  spec: {
    ...NONE,
    category: 'UTILITY',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: { format: 'TEXT', text: UTIL_HEADER },
    body: { text: UTIL_BODY },
    footer: { text: SHOP_FOOTER },
    buttons: [
      { type: 'QUICK_REPLY', text: 'Ready for pickup?' },
      {
        type: 'URL',
        text: 'Track order',
        url: DYNAMIC_URL,
        urlType: 'DYNAMIC',
      },
      { type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: '+15550134' },
    ],
    variables: [
      bodyVar('1', 'Sara', { kind: 'contact.first_name' }),
      bodyVar('2', '#1042'),
      {
        component: 'BUTTON',
        key: '1',
        buttonIndex: 1,
        sample: '1042',
        fillFrom: { kind: 'same_as', component: 'BODY', key: '2' },
      },
    ],
    ttlSeconds: 600,
    categoryHintDismissedFor: 'body-hash-c6',
  },
  handles: {},
  expected: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    message_send_ttl_seconds: 600,
    components: [
      { type: 'HEADER', format: 'TEXT', text: UTIL_HEADER },
      {
        type: 'BODY',
        text: UTIL_BODY,
        example: { body_text: [['Sara', '#1042']] },
      },
      { type: 'FOOTER', text: SHOP_FOOTER },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Ready for pickup?' },
          {
            type: 'URL',
            text: 'Track order',
            url: DYNAMIC_URL,
            example: ['1042'],
          },
          { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+15550134' },
        ],
      },
    ],
  },
};

const C7: GoldenCompileCase = {
  id: 'C7',
  spec: {
    ...NONE,
    category: 'UTILITY',
    type: 'FLOW',
    parameterFormat: 'POSITIONAL',
    body: { text: C7_BODY },
    footer: { text: SHOP_FOOTER },
    buttons: [
      {
        type: 'FLOW',
        text: 'Give feedback',
        flowId: 'flow-2',
        flowName: 'Order feedback',
        icon: 'REVIEW',
      },
    ],
    ttlSeconds: 3600,
  },
  handles: {},
  expected: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    message_send_ttl_seconds: 3600,
    components: [
      { type: 'BODY', text: C7_BODY },
      { type: 'FOOTER', text: SHOP_FOOTER },
      {
        type: 'BUTTONS',
        buttons: [
          {
            type: 'FLOW',
            text: 'Give feedback',
            flow_id: 'flow-2',
            flow_action: 'NAVIGATE',
            icon: 'REVIEW',
          },
        ],
      },
    ],
  },
};

const C8: GoldenCompileCase = {
  id: 'C8',
  spec: {
    ...NONE,
    category: 'UTILITY',
    type: 'CALL_PERMISSION',
    parameterFormat: 'POSITIONAL',
    body: { text: C8_BODY },
    footer: { text: SHOP_FOOTER },
    callPermission: true,
    ttlSeconds: 3600,
  },
  handles: {},
  expected: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    message_send_ttl_seconds: 3600,
    components: [
      { type: 'BODY', text: C8_BODY },
      { type: 'FOOTER', text: SHOP_FOOTER },
      { type: 'CALL_PERMISSION_REQUEST' },
    ],
  },
};

function otpSpec(otp: Partial<NonNullable<TemplateSpec['otp']>>): TemplateSpec {
  return {
    ...NONE,
    category: 'AUTHENTICATION',
    type: 'OTP',
    parameterFormat: 'POSITIONAL',
    body: { text: '' },
    otp: {
      deliveryType: 'COPY_CODE',
      supportedApps: [],
      zeroTapTermsAccepted: false,
      addSecurityRecommendation: true,
      codeExpirationMinutes: 10,
      buttonText: 'Copy code',
      ...otp,
    },
    ttlSeconds: 600,
  };
}

function otpExpected(button: Record<string, unknown>): MetaCreateBody {
  return {
    category: 'AUTHENTICATION',
    parameter_format: 'POSITIONAL',
    message_send_ttl_seconds: 600,
    components: [
      { type: 'BODY', add_security_recommendation: true },
      { type: 'FOOTER', code_expiration_minutes: 10 },
      { type: 'BUTTONS', buttons: [button] },
    ],
  };
}

const SUPPORTED_APPS_META = [
  { package_name: 'co.daybreak.app', signature_hash: 'K8a/AZ3cl2r' },
];

const C9_COPY: GoldenCompileCase = {
  id: 'C9-copy',
  spec: otpSpec({}),
  handles: {},
  expected: otpExpected({
    type: 'OTP',
    otp_type: 'COPY_CODE',
    text: 'Copy code',
  }),
};

const C9_ONE_TAP: GoldenCompileCase = {
  id: 'C9-onetap',
  spec: otpSpec({
    deliveryType: 'ONE_TAP',
    supportedApps: [APP],
    buttonText: 'Autofill',
  }),
  handles: {},
  expected: otpExpected({
    type: 'OTP',
    otp_type: 'ONE_TAP',
    text: 'Copy code',
    autofill_text: 'Autofill',
    supported_apps: SUPPORTED_APPS_META,
  }),
};

const C9_ZERO_TAP: GoldenCompileCase = {
  id: 'C9-zerotap',
  spec: otpSpec({
    deliveryType: 'ZERO_TAP',
    supportedApps: [APP],
    zeroTapTermsAccepted: true,
    buttonText: 'Autofill',
  }),
  handles: {},
  expected: otpExpected({
    type: 'OTP',
    otp_type: 'ZERO_TAP',
    text: 'Copy code',
    autofill_text: 'Autofill',
    supported_apps: SUPPORTED_APPS_META,
    zero_tap_terms_accepted: true,
  }),
};

export const GOLDEN_COMPILE_CASES: GoldenCompileCase[] = [
  C1,
  C1_NAMED,
  C1c,
  C1d,
  C1e,
  C1f,
  C1_DYN,
  C2,
  C2_MPM,
  C3,
  C4,
  C5,
  C6,
  C7,
  C8,
  C9_COPY,
  C9_ONE_TAP,
  C9_ZERO_TAP,
];

/** A copy of `obj` without `keys`. */
function omit(obj: object, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj).filter(([key]) => !keys.includes(key)),
  );
}

function stripButton(button: ButtonSpec): unknown {
  if (button.type === 'COPY_CODE') return omit(button, ['whenSending']);
  if (button.type === 'FLOW') return omit(button, ['flowName']);
  return button;
}

/**
 * The spec without the fields only Schedura knows, which Meta never receives
 * and so parse can't give back: each variable's `fillFrom`, the header's and
 * each card's `sample` + `whenSending`, COPY_CODE `whenSending`, FLOW
 * `flowName` and `categoryHintDismissedFor`.
 */
export function stripLocal(spec: TemplateSpec): unknown {
  return {
    ...omit(spec, ['categoryHintDismissedFor']),
    header:
      spec.header === null
        ? null
        : omit(spec.header, ['sample', 'whenSending']),
    buttons: spec.buttons.map(stripButton),
    variables: spec.variables.map((v) => omit(v, ['fillFrom'])),
    carousel:
      spec.carousel === null
        ? null
        : {
            cards: spec.carousel.cards.map((card) => ({
              ...card,
              header: omit(card.header, ['sample', 'whenSending']),
              buttons: card.buttons.map(stripButton),
            })),
          },
  };
}
