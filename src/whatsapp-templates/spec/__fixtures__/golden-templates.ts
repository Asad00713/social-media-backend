// Golden fixtures of the WhatsApp templates compile/parse module (spec §5.9):
// one per builder frame example (C1, C1c–C1f, C2 both formats, C3–C9, C9 in all
// three delivery types), plus three templates we can't represent (OTHER).
//
// `meta` is the row as Meta RETURNS it on GET: UPPERCASE enums, the OTP button
// as `URL`, media samples as Meta's https URLs, a dynamic URL's example as the
// whole URL. `spec` is what parseComponents must produce from it: every
// `fillFrom` is `ask` (Meta doesn't know ours) and no Schedura-only field is set.
//
// Texts are copied from the frames (FigmaWithClaude/wa-templates-skeleton/build.js).
// Not in the frames, so made up here: the media URLs, the dynamic URL's sample
// (C6), the Flow ids, the multi-product header (C2 MPM) and the OTHER templates.
// BE-2 reuses these for the compile round-trip: keep the names stable.

import type { MetaTemplateInput } from '../whatsapp-template-spec';
import type {
  TemplateSpec,
  TemplateType,
} from '../../types/template-spec.types';

export interface GoldenTemplate {
  id: string;
  meta: MetaTemplateInput;
  type: TemplateType;
  spec: TemplateSpec | null;
}

const SHOP_FOOTER = 'Daybreak Coffee · Elm St';
const MKT_HEADER = 'The weekend box is back';
const MKT_BODY =
  'Hi {{1}}, the weekend pastry box is back. Use code {{2}} for 10% off this week.';
const MKT_FOOTER = 'Reply STOP to opt out';
const LATTE_BODY =
  'Hi {{1}}, watch how we pour the maple oat latte. Order one before 11 for a free extra shot.';
const UTIL_BODY =
  'Hi {{1}}, thanks for your order {{2}}. We’ll message you when it’s ready for pickup.';
const CATALOG_BODY = 'Fresh beans every Saturday. Browse this week’s roasts.';
const OTP_BODY =
  '*{{1}}* is your verification code. For your security, do not share this code.';
const OTP_FOOTER = 'This code expires in 10 minutes.';

const IMAGE_URL =
  'https://scontent.whatsapp.net/v/t61.29466-34/weekend-box.jpg?ccb=1-7';
const VIDEO_URL =
  'https://scontent.whatsapp.net/v/t61.29466-34/latte-art.mp4?ccb=1-7';
const DOCUMENT_URL =
  'https://scontent.whatsapp.net/v/t61.29466-34/receipt-1042.pdf?ccb=1-7';
const CARD_1_URL =
  'https://scontent.whatsapp.net/v/t61.29466-34/maple-latte.jpg?ccb=1-7';
const CARD_2_URL =
  'https://scontent.whatsapp.net/v/t61.29466-34/iced-chai.jpg?ccb=1-7';
const OTP_URL = 'https://www.whatsapp.com/otp/code/';
/** Meta's GET adds the code slot to the OTP URL, with the sample code as its example. */
const OTP_CODE_SLOT = '&code=otp{{1}}';
const OTP_CODE_SAMPLE = '&code=otp123456';

/** The OTP button as Meta returns it on GET: a URL with the code slot at the end. */
function otpUrlButton(query: string): Record<string, unknown> {
  const url = `${OTP_URL}?${query}`;
  return {
    type: 'URL',
    text: 'Copy code',
    url: `${url}${OTP_CODE_SLOT}`,
    example: [`${url}${OTP_CODE_SAMPLE}`],
  };
}
const APP = { packageName: 'co.daybreak.app', signatureHash: 'K8a/AZ3cl2r' };
const APP_QUERY =
  'cta_display_name=Autofill&package_name=co.daybreak.app&signature_hash=K8a%2FAZ3cl2r';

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

const MKT_VARIABLES: TemplateSpec['variables'] = [
  { component: 'BODY', key: '1', sample: 'Sara', fillFrom: { kind: 'ask' } },
  { component: 'BODY', key: '2', sample: 'BOX10', fillFrom: { kind: 'ask' } },
];
const MKT_BODY_META = {
  type: 'BODY',
  text: MKT_BODY,
  example: { body_text: [['Sara', 'BOX10']] },
};
const ORDER_NOW_META = {
  type: 'BUTTONS',
  buttons: [{ type: 'URL', text: 'Order now', url: 'https://daybreak.co/box' }],
};
const ORDER_NOW: TemplateSpec['buttons'] = [
  {
    type: 'URL',
    text: 'Order now',
    url: 'https://daybreak.co/box',
    urlType: 'STATIC',
  },
];

const C1: GoldenTemplate = {
  id: 'C1',
  meta: {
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
          { type: 'URL', text: 'Order now', url: 'https://daybreak.co/box' },
          { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+15550134' },
        ],
      },
    ],
  },
  type: 'DEFAULT',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: { format: 'TEXT', text: MKT_HEADER },
    body: { text: MKT_BODY },
    footer: { text: MKT_FOOTER },
    buttons: [
      { type: 'QUICK_REPLY', text: 'Remind me Saturday' },
      ...ORDER_NOW,
      { type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: '+15550134' },
    ],
    variables: MKT_VARIABLES,
  },
};

const C1c: GoldenTemplate = {
  id: 'C1c',
  meta: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      {
        type: 'HEADER',
        format: 'IMAGE',
        example: { header_handle: [IMAGE_URL] },
      },
      MKT_BODY_META,
      { type: 'FOOTER', text: MKT_FOOTER },
      ORDER_NOW_META,
    ],
  },
  type: 'DEFAULT',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: {
      format: 'IMAGE',
      sample: { source: 'meta', url: IMAGE_URL },
      whenSending: 'template_file',
    },
    body: { text: MKT_BODY },
    footer: { text: MKT_FOOTER },
    buttons: ORDER_NOW,
    variables: MKT_VARIABLES,
  },
};

// No parameter_format on this one: parse infers POSITIONAL from the keys.
const C1d: GoldenTemplate = {
  id: 'C1d',
  meta: {
    category: 'MARKETING',
    components: [
      {
        type: 'HEADER',
        format: 'VIDEO',
        example: { header_handle: [VIDEO_URL] },
      },
      {
        type: 'BODY',
        text: LATTE_BODY,
        example: { body_text: [['Sara']] },
      },
      { type: 'FOOTER', text: MKT_FOOTER },
      ORDER_NOW_META,
    ],
  },
  type: 'DEFAULT',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: {
      format: 'VIDEO',
      sample: { source: 'meta', url: VIDEO_URL },
      whenSending: 'template_file',
    },
    body: { text: LATTE_BODY },
    footer: { text: MKT_FOOTER },
    buttons: ORDER_NOW,
    variables: [
      {
        component: 'BODY',
        key: '1',
        sample: 'Sara',
        fillFrom: { kind: 'ask' },
      },
    ],
  },
};

const C1E_BODY =
  'Hi {{1}}, here’s the receipt for your order {{2}}. Thanks for coming in!';
const C1e: GoldenTemplate = {
  id: 'C1e',
  meta: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    components: [
      {
        type: 'HEADER',
        format: 'DOCUMENT',
        example: { header_handle: [DOCUMENT_URL] },
      },
      {
        type: 'BODY',
        text: C1E_BODY,
        example: { body_text: [['Sara', '#1042']] },
      },
      { type: 'FOOTER', text: SHOP_FOOTER },
    ],
  },
  type: 'DEFAULT',
  spec: {
    ...NONE,
    category: 'UTILITY',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    // The frame's "Ask when sending" is a local choice: parse can't know it.
    header: {
      format: 'DOCUMENT',
      sample: { source: 'meta', url: DOCUMENT_URL },
      whenSending: 'template_file',
    },
    body: { text: C1E_BODY },
    footer: { text: SHOP_FOOTER },
    variables: [
      {
        component: 'BODY',
        key: '1',
        sample: 'Sara',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'BODY',
        key: '2',
        sample: '#1042',
        fillFrom: { kind: 'ask' },
      },
    ],
  },
};

const C1F_BODY =
  'Hi {{1}}, your order is ready for pickup here. Show this message at the counter.';
const C1f: GoldenTemplate = {
  id: 'C1f',
  meta: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'LOCATION' },
      {
        type: 'BODY',
        text: C1F_BODY,
        example: { body_text: [['Sara']] },
      },
      { type: 'FOOTER', text: SHOP_FOOTER },
      {
        type: 'BUTTONS',
        buttons: [{ type: 'QUICK_REPLY', text: 'On my way' }],
      },
    ],
  },
  type: 'DEFAULT',
  spec: {
    ...NONE,
    category: 'UTILITY',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: { format: 'LOCATION', whenSending: { kind: 'ask' } },
    body: { text: C1F_BODY },
    footer: { text: SHOP_FOOTER },
    buttons: [{ type: 'QUICK_REPLY', text: 'On my way' }],
    variables: [
      {
        component: 'BODY',
        key: '1',
        sample: 'Sara',
        fillFrom: { kind: 'ask' },
      },
    ],
  },
};

const C2_CATALOG: GoldenTemplate = {
  id: 'C2_CATALOG',
  meta: {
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
  type: 'CATALOG',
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
};

const MPM_HEADER = 'This week’s roasts';
const C2_MPM: GoldenTemplate = {
  id: 'C2_MPM',
  meta: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'TEXT', text: MPM_HEADER },
      { type: 'BODY', text: CATALOG_BODY },
      { type: 'FOOTER', text: SHOP_FOOTER },
      { type: 'BUTTONS', buttons: [{ type: 'MPM', text: 'View items' }] },
    ],
  },
  type: 'CATALOG',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'CATALOG',
    parameterFormat: 'POSITIONAL',
    header: { format: 'TEXT', text: MPM_HEADER },
    body: { text: CATALOG_BODY },
    footer: { text: SHOP_FOOTER },
    buttons: [{ type: 'MPM', text: 'View items' }],
    catalog: { format: 'MPM' },
  },
};

// Meta returns no flow_name (we never send one) and here no icon: '' and DEFAULT.
const C3_BODY = 'Book a table for this weekend in a few taps.';
const C3: GoldenTemplate = {
  id: 'C3',
  meta: {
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
            flow_id: '1290465481930127',
            flow_action: 'NAVIGATE',
          },
        ],
      },
    ],
  },
  type: 'FLOW',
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
        flowId: '1290465481930127',
        flowName: '',
        icon: 'DEFAULT',
      },
    ],
  },
};

const C4_BODY = 'We’d like to call you about your catering order.';
const C4: GoldenTemplate = {
  id: 'C4',
  meta: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: C4_BODY },
      { type: 'FOOTER', text: SHOP_FOOTER },
      { type: 'CALL_PERMISSION_REQUEST' },
    ],
  },
  type: 'CALL_PERMISSION',
  spec: {
    ...NONE,
    category: 'MARKETING',
    type: 'CALL_PERMISSION',
    parameterFormat: 'POSITIONAL',
    body: { text: C4_BODY },
    footer: { text: SHOP_FOOTER },
    callPermission: true,
  },
};

const C5_BODY = 'Three new drinks this week. Swipe to see them.';
const ORDER_CARD_BUTTON_META = {
  type: 'BUTTONS',
  buttons: [{ type: 'URL', text: 'Order', url: 'https://daybreak.co/menu' }],
};
const ORDER_CARD_BUTTON: TemplateSpec['buttons'] = [
  {
    type: 'URL',
    text: 'Order',
    url: 'https://daybreak.co/menu',
    urlType: 'STATIC',
  },
];
const C5: GoldenTemplate = {
  id: 'C5',
  meta: {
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
                example: { header_handle: [CARD_1_URL] },
              },
              { type: 'BODY', text: 'Maple oat latte' },
              ORDER_CARD_BUTTON_META,
            ],
          },
          {
            components: [
              {
                type: 'HEADER',
                format: 'IMAGE',
                example: { header_handle: [CARD_2_URL] },
              },
              { type: 'BODY', text: 'Iced chai' },
              ORDER_CARD_BUTTON_META,
            ],
          },
        ],
      },
    ],
  },
  type: 'CAROUSEL',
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
            sample: { source: 'meta', url: CARD_1_URL },
            whenSending: 'template_file',
          },
          body: { text: 'Maple oat latte' },
          buttons: ORDER_CARD_BUTTON,
        },
        {
          header: {
            format: 'IMAGE',
            sample: { source: 'meta', url: CARD_2_URL },
            whenSending: 'template_file',
          },
          body: { text: 'Iced chai' },
          buttons: ORDER_CARD_BUTTON,
        },
      ],
    },
  },
};

// Validity "1 hour" = 3,600 s. The URL example comes back as the whole URL.
const C6: GoldenTemplate = {
  id: 'C6',
  meta: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    message_send_ttl_seconds: 3600,
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Your order is confirmed' },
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
            url: 'https://daybreak.co/o/{{1}}',
            example: ['https://daybreak.co/o/1042'],
          },
          { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+15550134' },
        ],
      },
    ],
  },
  type: 'DEFAULT',
  spec: {
    ...NONE,
    category: 'UTILITY',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: { format: 'TEXT', text: 'Your order is confirmed' },
    body: { text: UTIL_BODY },
    footer: { text: SHOP_FOOTER },
    buttons: [
      { type: 'QUICK_REPLY', text: 'Ready for pickup?' },
      {
        type: 'URL',
        text: 'Track order',
        url: 'https://daybreak.co/o/{{1}}',
        urlType: 'DYNAMIC',
      },
      { type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: '+15550134' },
    ],
    variables: [
      {
        component: 'BODY',
        key: '1',
        sample: 'Sara',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'BODY',
        key: '2',
        sample: '#1042',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'BUTTON',
        key: '1',
        buttonIndex: 1,
        sample: '1042',
        fillFrom: { kind: 'ask' },
      },
    ],
    ttlSeconds: 3600,
  },
};

const C7_BODY = 'Tell us how your order went. It takes 30 seconds.';
const C7: GoldenTemplate = {
  id: 'C7',
  meta: {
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
            flow_id: '884213690171455',
            flow_action: 'NAVIGATE',
            icon: 'REVIEW',
          },
        ],
      },
    ],
  },
  type: 'FLOW',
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
        flowId: '884213690171455',
        flowName: '',
        icon: 'REVIEW',
      },
    ],
    ttlSeconds: 3600,
  },
};

const C8_BODY = 'Can we call you to confirm your delivery time?';
const C8: GoldenTemplate = {
  id: 'C8',
  meta: {
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    message_send_ttl_seconds: 3600,
    components: [
      { type: 'BODY', text: C8_BODY },
      { type: 'FOOTER', text: SHOP_FOOTER },
      { type: 'CALL_PERMISSION_REQUEST' },
    ],
  },
  type: 'CALL_PERMISSION',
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
};

/** An authentication template as Meta returns it: the OTP button comes back as URL. */
function otpMeta(button: Record<string, unknown>): MetaTemplateInput {
  return {
    category: 'AUTHENTICATION',
    parameter_format: 'POSITIONAL',
    message_send_ttl_seconds: 600,
    components: [
      {
        type: 'BODY',
        text: OTP_BODY,
        add_security_recommendation: true,
        example: { body_text: [['123456']] },
      },
      { type: 'FOOTER', text: OTP_FOOTER, code_expiration_minutes: 10 },
      { type: 'BUTTONS', buttons: [button] },
    ],
  };
}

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

const C9_ZERO_TAP: GoldenTemplate = {
  id: 'C9_ZERO_TAP',
  meta: otpMeta(otpUrlButton(`otp_type=ZERO_TAP&${APP_QUERY}`)),
  type: 'OTP',
  spec: otpSpec({
    deliveryType: 'ZERO_TAP',
    supportedApps: [APP],
    zeroTapTermsAccepted: true,
    buttonText: 'Autofill',
  }),
};

const C9_ONE_TAP: GoldenTemplate = {
  id: 'C9_ONE_TAP',
  meta: otpMeta(otpUrlButton(`otp_type=ONE_TAP&${APP_QUERY}`)),
  type: 'OTP',
  spec: otpSpec({
    deliveryType: 'ONE_TAP',
    supportedApps: [APP],
    buttonText: 'Autofill',
  }),
};

const C9_COPY_CODE: GoldenTemplate = {
  id: 'C9_COPY_CODE',
  meta: otpMeta(otpUrlButton('otp_type=COPY_CODE')),
  type: 'OTP',
  spec: otpSpec({}),
};

// ---- Not representable: read-only, `spec: null` ----

const LTO: GoldenTemplate = {
  id: 'LTO',
  meta: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      {
        type: 'HEADER',
        format: 'IMAGE',
        example: { header_handle: [IMAGE_URL] },
      },
      {
        type: 'LIMITED_TIME_OFFER',
        limited_time_offer: { text: 'Weekend only!', has_expiration: true },
      },
      {
        type: 'BODY',
        text: 'Hi {{1}}, the weekend box is 10% off until Sunday.',
        example: { body_text: [['Sara']] },
      },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'COPY_CODE', example: 'BOX10' },
          {
            type: 'URL',
            text: 'Order now',
            url: 'https://daybreak.co/box/{{1}}',
            example: ['https://daybreak.co/box/weekend'],
          },
        ],
      },
    ],
  },
  type: 'OTHER',
  spec: null,
};

const PRODUCT_CAROUSEL: GoldenTemplate = {
  id: 'PRODUCT_CAROUSEL',
  meta: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: 'Our two best sellers this week.' },
      {
        type: 'CAROUSEL',
        cards: [0, 1].map(() => ({
          components: [
            { type: 'HEADER', format: 'PRODUCT' },
            { type: 'BUTTONS', buttons: [{ type: 'SPM', text: 'View' }] },
          ],
        })),
      },
    ],
  },
  type: 'OTHER',
  spec: null,
};

// No product header, so only the SPM button makes it unrepresentable.
const SPM: GoldenTemplate = {
  id: 'SPM',
  meta: {
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: 'The maple oat latte beans are back in stock.' },
      { type: 'FOOTER', text: SHOP_FOOTER },
      { type: 'BUTTONS', buttons: [{ type: 'SPM', text: 'View' }] },
    ],
  },
  type: 'OTHER',
  spec: null,
};

export const GOLDEN_TEMPLATES: GoldenTemplate[] = [
  C1,
  C1c,
  C1d,
  C1e,
  C1f,
  C2_CATALOG,
  C2_MPM,
  C3,
  C4,
  C5,
  C6,
  C7,
  C8,
  C9_ZERO_TAP,
  C9_ONE_TAP,
  C9_COPY_CODE,
  LTO,
  PRODUCT_CAROUSEL,
  SPM,
];
