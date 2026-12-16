import { checkSpecShape } from '../spec/spec-shape';
import {
  libraryItemToSpec,
  libraryListItem,
  readLibraryItem,
  toMetaButtonInputs,
} from './library-template';
import {
  ADDRESS_UPDATE,
  PAYMENT_DUE,
  VERIFY_CODE,
} from './library-template.fixture';

describe('libraryItemToSpec', () => {
  it('address_update (UTILITY) → DEFAULT, positional, body_params as samples, each filled by asking', () => {
    const spec = libraryItemToSpec(ADDRESS_UPDATE);

    expect(spec).toMatchObject({
      version: 1,
      category: 'UTILITY',
      type: 'DEFAULT',
      parameterFormat: 'POSITIONAL',
      header: null,
      body: {
        text: 'Hi {{1}}, your delivery address for order {{2}} was updated.',
      },
      footer: null,
      otp: null,
      ttlSeconds: null,
    });
    expect(spec.buttons).toEqual([
      {
        type: 'URL',
        text: 'Verify account',
        url: 'https://www.example.com/{{1}}',
        urlType: 'DYNAMIC',
      },
    ]);
    expect(spec.variables).toEqual([
      {
        component: 'BODY',
        key: '1',
        sample: 'Pablo',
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
        buttonIndex: 0,
        sample: '',
        fillFrom: { kind: 'ask' },
      },
    ]);
  });

  it('is a spec BE-1 accepts as a draft (Customise posts it to POST /drafts)', () => {
    for (const item of [ADDRESS_UPDATE, PAYMENT_DUE, VERIFY_CODE]) {
      expect(checkSpecShape(libraryItemToSpec(item)).ok).toBe(true);
    }
  });

  it('keeps a text header, phone and quick-reply buttons in Meta’s order', () => {
    const spec = libraryItemToSpec(PAYMENT_DUE);
    expect(spec.header).toEqual({ format: 'TEXT', text: 'Payment reminder' });
    expect(spec.buttons).toEqual([
      { type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: '+12025550134' },
      { type: 'QUICK_REPLY', text: 'Already paid' },
    ]);
    expect(spec.variables.map((v) => v.sample)).toEqual([
      'Pablo',
      '$42.00',
      'Dec 20',
    ]);
  });

  it('AUTHENTICATION → the empty OTP spec with the item’s passcode type and button text', () => {
    const spec = libraryItemToSpec(VERIFY_CODE);
    expect(spec).toMatchObject({
      category: 'AUTHENTICATION',
      type: 'OTP',
      body: { text: '' },
      buttons: [],
      variables: [],
      ttlSeconds: 600,
      otp: {
        deliveryType: 'ONE_TAP',
        supportedApps: [],
        zeroTapTermsAccepted: false,
        addSecurityRecommendation: true,
        codeExpirationMinutes: 10,
        buttonText: 'Autofill',
      },
    });
  });

  it('an AUTHENTICATION item with no button keeps the COPY_CODE defaults', () => {
    const spec = libraryItemToSpec({ ...VERIFY_CODE, buttons: undefined });
    expect(spec.otp).toMatchObject({
      deliveryType: 'COPY_CODE',
      buttonText: 'Copy code',
    });
  });

  it('tolerates a bare item: no params, no buttons, missing samples stay empty', () => {
    const spec = libraryItemToSpec({
      name: 'bare',
      language: 'en_US',
      category: 'utility',
      body: 'Order {{1}} shipped.',
    });
    expect(spec.category).toBe('UTILITY');
    expect(spec.buttons).toEqual([]);
    expect(spec.variables).toEqual([
      { component: 'BODY', key: '1', sample: '', fillFrom: { kind: 'ask' } },
    ]);
  });
});

describe('libraryListItem', () => {
  it('preview keeps typed placeholders; previewExamples fills Meta’s examples', () => {
    const item = libraryListItem(ADDRESS_UPDATE);

    expect(item.preview.body).toBe(
      'Hi {{text}}, your delivery address for order {{text}} was updated.',
    );
    expect(item.preview.body).toContain('{{text}}');
    expect(item.previewExamples.body).toBe(
      'Hi Pablo, your delivery address for order #1042 was updated.',
    );
    expect(item.previewExamples.body).toContain('Pablo');
    expect(item.preview.buttons).toEqual([
      { type: 'URL', text: 'Verify account' },
    ]);
  });

  it('lower-cases each parameter type ({{amount}}, {{date}})', () => {
    expect(libraryListItem(PAYMENT_DUE).preview.body).toBe(
      'Hi {{text}}, your payment of {{amount}} is due on {{date}}.',
    );
  });

  it('carries name, category, Meta’s topic enum, usecase, language and the spec', () => {
    const item = libraryListItem(ADDRESS_UPDATE);
    expect(item).toMatchObject({
      name: 'address_update',
      category: 'UTILITY',
      topic: 'ORDER_MANAGEMENT',
      usecase: 'ADDRESS_UPDATE',
      language: 'en_US',
    });
    expect(item.spec).toEqual(libraryItemToSpec(ADDRESS_UPDATE));
  });

  it('a missing topic or usecase is null', () => {
    const item = libraryListItem(VERIFY_CODE);
    expect(item.topic).toBeNull();
    expect(item.usecase).toBeNull();
  });

  it('buttonInputs: the URL button needs a url', () => {
    expect(libraryListItem(ADDRESS_UPDATE).buttonInputs).toEqual([
      { index: 0, type: 'URL', text: 'Verify account', needs: 'url' },
    ]);
  });

  it('buttonInputs: a phone button needs a phone; a quick reply needs nothing', () => {
    expect(libraryListItem(PAYMENT_DUE).buttonInputs).toEqual([
      { index: 0, type: 'PHONE_NUMBER', text: 'Call us', needs: 'phone' },
    ]);
  });

  it('an AUTHENTICATION item previews Meta’s fixed passcode text and needs no input', () => {
    const item = libraryListItem(VERIFY_CODE);
    expect(item.category).toBe('AUTHENTICATION');
    expect(item.preview.body).toBe(
      '123456 is your verification code. For your security, do not share this code.',
    );
    expect(item.previewExamples).toEqual(item.preview);
    expect(item.buttonInputs).toEqual([]);
  });
});

describe('readLibraryItem', () => {
  it('reads Meta’s element as is', () => {
    expect(readLibraryItem(ADDRESS_UPDATE)).toEqual(ADDRESS_UPDATE);
  });

  it('null without a name or a category; wrong-typed optional fields are dropped', () => {
    expect(readLibraryItem({ category: 'UTILITY', body: 'x' })).toBeNull();
    expect(readLibraryItem({ name: 'x', body: 'x' })).toBeNull();
    expect(readLibraryItem('address_update')).toBeNull();
    expect(
      readLibraryItem({
        name: 'x',
        category: 'UTILITY',
        topic: 7,
        body: 'Hi',
        buttons: [
          { text: 'no type' },
          'junk',
          { type: 'QUICK_REPLY', text: 'Ok' },
        ],
      }),
    ).toEqual({
      name: 'x',
      language: '',
      category: 'UTILITY',
      body: 'Hi',
      buttons: [{ type: 'QUICK_REPLY', text: 'Ok' }],
    });
  });
});

describe('toMetaButtonInputs', () => {
  it('a static URL (no suffix example) is sent as its base_url only', () => {
    expect(
      toMetaButtonInputs([
        {
          type: 'URL',
          url: {
            baseUrl: 'https://daybreak.co/verify',
            urlSuffixExample: null,
          },
        },
      ]),
    ).toEqual([
      { type: 'URL', url: { base_url: 'https://daybreak.co/verify' } },
    ]);
  });

  it('a dynamic URL: {{1}} appended to the base, the example is the whole URL', () => {
    expect(
      toMetaButtonInputs([
        {
          type: 'URL',
          url: {
            baseUrl: 'https://daybreak.co/orders/',
            urlSuffixExample: '1042',
          },
        },
      ]),
    ).toEqual([
      {
        type: 'URL',
        url: {
          base_url: 'https://daybreak.co/orders/{{1}}',
          url_suffix_example: 'https://daybreak.co/orders/1042',
        },
      },
    ]);
  });

  it('a phone input becomes phone_number', () => {
    expect(
      toMetaButtonInputs([
        { type: 'PHONE_NUMBER', phoneNumber: '+12025550134' },
      ]),
    ).toEqual([{ type: 'PHONE_NUMBER', phone_number: '+12025550134' }]);
  });
});
