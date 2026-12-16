// Shared inputs of the §6 rules specs. READINESS_* are the frontend's
// `__fixtures__/builder.fixtures.ts` values, so the golden table runs against
// the same account on both sides.

import type { Readiness } from '../../types/readiness';
import type {
  ButtonSpec,
  CardSpec,
  MediaRef,
  OtpSpec,
  TemplateSpec,
} from '../../types/template-spec.types';

export const READINESS_OK: Readiness = {
  catalog: {
    state: 'connected',
    catalogId: '9001',
    name: 'Daybreak Coffee catalogue',
  },
  flows: {
    state: 'ok',
    published: [
      {
        id: 'flow-booking',
        name: 'Table booking',
        categories: ['APPOINTMENT_BOOKING'],
      },
      { id: 'flow-feedback', name: 'Order feedback', categories: ['SURVEY'] },
    ],
  },
  calling: [
    { channelId: 41, displayPhoneNumber: '+1 555 0134', state: 'enabled' },
  ],
};

export const READINESS_MISSING: Readiness = {
  catalog: { state: 'missing' },
  flows: { state: 'none', published: [] },
  calling: [
    { channelId: 41, displayPhoneNumber: '+1 555 0134', state: 'disabled' },
  ],
};

export const READINESS_UNKNOWN: Readiness = {
  catalog: { state: 'unknown' },
  flows: { state: 'unknown', published: [] },
  calling: [
    { channelId: 41, displayPhoneNumber: '+1 555 0134', state: 'unknown' },
  ],
};

export const IMAGE_SAMPLE: MediaRef = {
  source: 'upload',
  r2Key: 'wa-samples/weekend-box.jpg',
  url: 'https://cdn.example.test/wa-samples/weekend-box.jpg',
  name: 'weekend-box.jpg',
  mimeType: 'image/jpeg',
  sizeBytes: 412000,
};

/** A MARKETING · DEFAULT template that passes every blocking rule. */
export function specWith(patch: Partial<TemplateSpec> = {}): TemplateSpec {
  return {
    version: 1,
    category: 'MARKETING',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: null,
    body: { text: 'Fresh beans every Saturday. Reply STOP to opt out.' },
    footer: null,
    buttons: [],
    variables: [],
    carousel: null,
    catalog: null,
    callPermission: false,
    otp: null,
    ttlSeconds: null,
    categoryHintDismissedFor: null,
    ...patch,
  };
}

const ORDER_URL: ButtonSpec = {
  type: 'URL',
  text: 'Order',
  url: 'https://daybreak.co/menu',
  urlType: 'STATIC',
};

/** One carousel card with an image sample, text and one button. */
export function cardWith(buttons: ButtonSpec[] = [ORDER_URL]): CardSpec {
  return {
    header: {
      format: 'IMAGE',
      sample: IMAGE_SAMPLE,
      whenSending: 'template_file',
    },
    body: { text: 'Maple oat latte' },
    buttons,
  };
}

/** A MARKETING · CAROUSEL template with `cards`. */
export function carouselWith(cards: CardSpec[]): TemplateSpec {
  return specWith({
    type: 'CAROUSEL',
    body: { text: 'Three new drinks this week. Swipe to see them.' },
    carousel: { cards },
  });
}

/** An AUTHENTICATION · OTP template; `patch` changes its otp settings. */
export function otpSpecWith(patch: Partial<OtpSpec> = {}): TemplateSpec {
  return specWith({
    category: 'AUTHENTICATION',
    type: 'OTP',
    body: { text: '' },
    otp: {
      deliveryType: 'COPY_CODE',
      supportedApps: [],
      zeroTapTermsAccepted: false,
      addSecurityRecommendation: true,
      codeExpirationMinutes: 10,
      buttonText: 'Copy code',
      ...patch,
    },
    ttlSeconds: 600,
  });
}
