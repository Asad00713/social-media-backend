// Meta template library items, as `GET /message_template_library` lists
// them (shape per live test L14). Used by the converter and service specs.

import type { MetaLibraryItem } from './library-template';

/** UTILITY, two typed body parameters and a dynamic URL button. */
export const ADDRESS_UPDATE: MetaLibraryItem = {
  name: 'address_update',
  language: 'en_US',
  category: 'UTILITY',
  topic: 'ORDER_MANAGEMENT',
  usecase: 'ADDRESS_UPDATE',
  industry: ['E_COMMERCE'],
  body: 'Hi {{1}}, your delivery address for order {{2}} was updated.',
  body_params: ['Pablo', '#1042'],
  body_param_types: ['TEXT', 'TEXT'],
  buttons: [
    {
      type: 'URL',
      text: 'Verify account',
      url: 'https://www.example.com/{{1}}',
    },
  ],
};

/** UTILITY with a text header, a date parameter, a phone and a quick reply. */
export const PAYMENT_DUE: MetaLibraryItem = {
  name: 'payment_due_reminder',
  language: 'en_US',
  category: 'UTILITY',
  topic: 'PAYMENTS',
  usecase: 'PAYMENT_DUE_REMINDER',
  header: 'Payment reminder',
  body: 'Hi {{1}}, your payment of {{2}} is due on {{3}}.',
  body_params: ['Pablo', '$42.00', 'Dec 20'],
  body_param_types: ['TEXT', 'AMOUNT', 'DATE'],
  buttons: [
    { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+12025550134' },
    { type: 'QUICK_REPLY', text: 'Already paid' },
  ],
};

/** AUTHENTICATION: Meta's fixed text and a one-tap passcode button. */
export const VERIFY_CODE: MetaLibraryItem = {
  name: 'verify_code_one_tap',
  language: 'en_US',
  category: 'AUTHENTICATION',
  body: '{{1}} is your verification code.',
  buttons: [{ type: 'OTP', otp_type: 'ONE_TAP', text: 'Autofill' }],
};

/** The library page as Meta answers it: the two items, a cursor, no summary. */
export const LIBRARY_PAGE_NO_SUMMARY = {
  data: [ADDRESS_UPDATE, VERIFY_CODE],
  paging: { cursors: { before: 'b0', after: 'c24' } },
};
