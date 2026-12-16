import type { TemplateSendValues } from '../types/send-contract';
import type { TemplateSpec } from '../types/template-spec.types';
import {
  compileSendComponents,
  countAskInputs,
  effectiveTemplateType,
  renderTemplateMessage,
  sendSupport,
  type SendableRow,
} from './template-send';

type Var = TemplateSendValues['variables'][number];

const BASE: SendableRow = {
  id: 'tpl-1',
  name: 'order_confirmation',
  language: 'en_US',
  category: 'UTILITY',
  parameterFormat: 'POSITIONAL',
  templateType: 'DEFAULT',
  spec: null,
  components: [],
};

function rowOf(
  components: unknown[],
  over: Partial<SendableRow> = {},
): SendableRow {
  return {
    ...BASE,
    ...over,
    components: components as SendableRow['components'],
  };
}

const body = (key: string, value: string): Var => ({
  component: 'BODY',
  key,
  value,
});
const valuesOf = (
  variables: Var[],
  extra: Partial<TemplateSendValues> = {},
): TemplateSendValues => ({ variables, ...extra });

const ORDER_COMPONENTS = [
  { type: 'HEADER', format: 'TEXT', text: 'Your order is confirmed' },
  {
    type: 'BODY',
    text: 'Hi {{1}}, thanks for your order {{2}}. We’ll message you when it’s ready for pickup.',
  },
  { type: 'FOOTER', text: 'Daybreak Coffee · Elm St' },
  {
    type: 'BUTTONS',
    buttons: [
      { type: 'URL', text: 'Track order', url: 'https://daybreak.co/o/{{1}}' },
    ],
  },
];

const ORDER_VALUES = valuesOf([
  body('1', 'Amy'),
  body('2', '#1042'),
  { component: 'BUTTON', key: '1', buttonIndex: 0, value: '1042' },
]);

function specOf(over: Partial<TemplateSpec>): TemplateSpec {
  return {
    version: 1,
    category: 'UTILITY',
    type: 'DEFAULT',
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
    ttlSeconds: null,
    categoryHintDismissedFor: null,
    ...over,
  };
}

describe('compileSendComponents', () => {
  it('compiles the order_confirmation template (positional, dynamic URL button)', () => {
    const out = compileSendComponents(rowOf(ORDER_COMPONENTS), ORDER_VALUES);
    expect(out.issues).toEqual([]);
    expect(out.components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Amy' },
          { type: 'text', text: '#1042' },
        ],
      },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: '1042' }],
      },
    ]);
  });

  it('sends parameter_name for a NAMED template', () => {
    const out = compileSendComponents(
      rowOf(
        [{ type: 'BODY', text: 'Hi {{first_name}}, your {{item}} is ready' }],
        { parameterFormat: 'NAMED' },
      ),
      valuesOf([body('first_name', 'Amy'), body('item', 'box')]),
    );
    expect(out.issues).toEqual([]);
    expect(out.components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', parameter_name: 'first_name', text: 'Amy' },
          { type: 'text', parameter_name: 'item', text: 'box' },
        ],
      },
    ]);
  });

  it('percent-encodes a URL suffix', () => {
    const out = compileSendComponents(
      rowOf(ORDER_COMPONENTS),
      valuesOf([
        body('1', 'Amy'),
        body('2', '#1042'),
        { component: 'BUTTON', key: '1', buttonIndex: 0, value: 'A/B 12' },
      ]),
    );
    expect(out.components[1]).toEqual({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: 'A%2FB%2012' }],
    });
  });

  it('puts a quick reply at its index among ALL buttons, behind a URL button', () => {
    const out = compileSendComponents(
      rowOf([
        { type: 'BODY', text: 'Ready?' },
        {
          type: 'BUTTONS',
          buttons: [
            { type: 'URL', text: 'Track', url: 'https://daybreak.co/o/{{1}}' },
            {
              type: 'PHONE_NUMBER',
              text: 'Call us',
              phone_number: '+15550134',
            },
            { type: 'QUICK_REPLY', text: 'Ready for pickup?' },
          ],
        },
      ]),
      valuesOf([{ component: 'BUTTON', key: '1', buttonIndex: 0, value: '9' }]),
    );
    expect(out.issues).toEqual([]);
    expect(out.components).toEqual([
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: '9' }],
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '2',
        parameters: [{ type: 'payload', payload: 'Ready for pickup?' }],
      },
    ]);
  });

  describe('text values', () => {
    it('reports a missing value as value.required at variables.BODY.2', () => {
      const out = compileSendComponents(
        rowOf(ORDER_COMPONENTS),
        valuesOf([
          body('1', 'Amy'),
          { component: 'BUTTON', key: '1', buttonIndex: 0, value: '1042' },
        ]),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({
          path: 'variables.BODY.2',
          rule: 'value.required',
        }),
      ]);
    });

    it('treats a blank value as missing', () => {
      const out = compileSendComponents(
        rowOf([{ type: 'BODY', text: 'Hi {{1}}' }]),
        valuesOf([body('1', '   ')]),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({
          path: 'variables.BODY.1',
          rule: 'value.required',
        }),
      ]);
    });

    it.each([
      ['a newline', 'a\nb'],
      ['a tab', 'a\tb'],
      ['five spaces in a row', 'a     b'],
    ])('rejects %s as value.format', (_label, value) => {
      const out = compileSendComponents(
        rowOf([{ type: 'BODY', text: 'Hi {{1}}' }]),
        valuesOf([body('1', value)]),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({
          path: 'variables.BODY.1',
          rule: 'value.format',
        }),
      ]);
    });

    it('allows four spaces in a row', () => {
      const out = compileSendComponents(
        rowOf([{ type: 'BODY', text: 'Hi {{1}}' }]),
        valuesOf([body('1', 'a    b')]),
      );
      expect(out.issues).toEqual([]);
    });

    it('trims a value before sending it', () => {
      const out = compileSendComponents(
        rowOf([{ type: 'BODY', text: 'Hi {{1}}' }]),
        valuesOf([body('1', '  Amy  ')]),
      );
      expect(out.components).toEqual([
        { type: 'body', parameters: [{ type: 'text', text: 'Amy' }] },
      ]);
    });
  });

  describe('header', () => {
    const IMAGE = [
      { type: 'HEADER', format: 'IMAGE' },
      { type: 'BODY', text: 'Look' },
    ];

    it('requires the file of a media header (path header)', () => {
      const out = compileSendComponents(rowOf(IMAGE), valuesOf([]));
      expect(out.issues).toEqual([
        expect.objectContaining({ path: 'header', rule: 'value.required' }),
      ]);
    });

    it('sends an image link', () => {
      const out = compileSendComponents(
        rowOf(IMAGE),
        valuesOf([], { header: { media: { link: 'https://cdn.x/a.jpg' } } }),
      );
      expect(out.components).toEqual([
        {
          type: 'header',
          parameters: [
            { type: 'image', image: { link: 'https://cdn.x/a.jpg' } },
          ],
        },
      ]);
    });

    it('drops the filename of an image header', () => {
      const out = compileSendComponents(
        rowOf(IMAGE),
        valuesOf([], {
          header: { media: { link: 'https://cdn.x/a.jpg', filename: 'a.jpg' } },
        }),
      );
      expect(out.components[0]).toEqual({
        type: 'header',
        parameters: [{ type: 'image', image: { link: 'https://cdn.x/a.jpg' } }],
      });
    });

    it('keeps the filename of a document header', () => {
      const out = compileSendComponents(
        rowOf([
          { type: 'HEADER', format: 'DOCUMENT' },
          { type: 'BODY', text: 'Invoice' },
        ]),
        valuesOf([], {
          header: {
            media: { link: 'https://cdn.x/i.pdf', filename: 'invoice.pdf' },
          },
        }),
      );
      expect(out.components[0]).toEqual({
        type: 'header',
        parameters: [
          {
            type: 'document',
            document: { link: 'https://cdn.x/i.pdf', filename: 'invoice.pdf' },
          },
        ],
      });
    });

    it('builds a location header and renders it as meta.header', () => {
      const location = {
        latitude: 51.5,
        longitude: -0.12,
        name: 'Daybreak Coffee',
        address: '12 Elm St',
      };
      const row = rowOf([
        { type: 'HEADER', format: 'LOCATION' },
        { type: 'BODY', text: 'Visit us' },
      ]);
      const values = valuesOf([], { header: { location } });
      expect(compileSendComponents(row, values).components).toEqual([
        { type: 'header', parameters: [{ type: 'location', location }] },
      ]);
      expect(renderTemplateMessage(row, values).meta.header).toEqual({
        kind: 'location',
        name: 'Daybreak Coffee',
        address: '12 Elm St',
      });
    });

    it('refuses a header link over 2000 characters, in the existing issue shape', () => {
      const row = rowOf([
        { type: 'HEADER', format: 'IMAGE' },
        { type: 'BODY', text: 'Look' },
      ]);
      const long = `https://cdn.x/${'a'.repeat(2000)}.png`;
      const out = compileSendComponents(
        row,
        valuesOf([], { header: { media: { link: long } } }),
      );
      expect(out.components).toEqual([]);
      expect(out.issues).toEqual([
        {
          path: 'header',
          rule: 'value.format',
          message: 'The file link must be a public https link.',
        },
      ]);
      const ok = `https://cdn.x/${'a'.repeat(1980)}.png`;
      expect(
        compileSendComponents(
          row,
          valuesOf([], { header: { media: { link: ok } } }),
        ).issues,
      ).toEqual([]);
    });

    it.each(['name', 'address'] as const)(
      'refuses a header place whose %s is over 1024 characters',
      (field) => {
        const row = rowOf([
          { type: 'HEADER', format: 'LOCATION' },
          { type: 'BODY', text: 'Visit us' },
        ]);
        const location = {
          latitude: 51.5,
          longitude: -0.12,
          name: 'Daybreak Coffee',
          address: '12 Elm St',
          [field]: 'x'.repeat(1025),
        };
        const out = compileSendComponents(
          row,
          valuesOf([], { header: { location } }),
        );
        expect(out.components).toEqual([]);
        expect(out.issues).toEqual([
          expect.objectContaining({ path: 'header', rule: 'value.format' }),
        ]);
        const fits = { ...location, [field]: 'x'.repeat(1024) };
        expect(
          compileSendComponents(
            row,
            valuesOf([], { header: { location: fits } }),
          ).issues,
        ).toEqual([]);
      },
    );

    it('requires the place of a location header', () => {
      const out = compileSendComponents(
        rowOf([{ type: 'HEADER', format: 'LOCATION' }]),
        valuesOf([]),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({ path: 'header', rule: 'value.required' }),
      ]);
    });

    describe('TEXT header with a variable', () => {
      const row = rowOf([
        { type: 'HEADER', format: 'TEXT', text: 'Your order {{1}}' },
        { type: 'BODY', text: 'Thanks' },
      ]);

      it('reads the value from the HEADER entry of variables', () => {
        const out = compileSendComponents(
          row,
          valuesOf([{ component: 'HEADER', key: '1', value: '#1042' }]),
        );
        expect(out.issues).toEqual([]);
        expect(out.components).toEqual([
          { type: 'header', parameters: [{ type: 'text', text: '#1042' }] },
        ]);
      });

      it('falls back to header.text for an older client', () => {
        const out = compileSendComponents(
          row,
          valuesOf([], { header: { text: '#77' } }),
        );
        expect(out.components).toEqual([
          { type: 'header', parameters: [{ type: 'text', text: '#77' }] },
        ]);
      });

      it('prefers the HEADER entry over header.text', () => {
        const out = compileSendComponents(
          row,
          valuesOf([{ component: 'HEADER', key: '1', value: '#1042' }], {
            header: { text: '#77' },
          }),
        );
        expect(out.components[0]).toEqual({
          type: 'header',
          parameters: [{ type: 'text', text: '#1042' }],
        });
      });

      it('requires a value (path variables.HEADER.1)', () => {
        const out = compileSendComponents(row, valuesOf([]));
        expect(out.issues).toEqual([
          expect.objectContaining({
            path: 'variables.HEADER.1',
            rule: 'value.required',
          }),
        ]);
      });

      it('renders the header line with the value', () => {
        const out = renderTemplateMessage(
          row,
          valuesOf([{ component: 'HEADER', key: '1', value: '#1042' }]),
        );
        expect(out.text).toBe('Your order #1042\nThanks');
        expect(out.meta.header).toEqual({
          kind: 'text',
          text: 'Your order #1042',
        });
      });
    });
  });

  it('reads lower-case stored components the same as upper-case', () => {
    const lower = [
      { type: 'header', format: 'text', text: 'Your order is confirmed' },
      {
        type: 'body',
        text: 'Hi {{1}}, thanks for your order {{2}}. We’ll message you when it’s ready for pickup.',
      },
      { type: 'footer', text: 'Daybreak Coffee · Elm St' },
      {
        type: 'buttons',
        buttons: [
          {
            type: 'url',
            text: 'Track order',
            url: 'https://daybreak.co/o/{{1}}',
          },
        ],
      },
    ];
    expect(compileSendComponents(rowOf(lower), ORDER_VALUES)).toEqual(
      compileSendComponents(rowOf(ORDER_COMPONENTS), ORDER_VALUES),
    );
    expect(renderTemplateMessage(rowOf(lower), ORDER_VALUES)).toEqual(
      renderTemplateMessage(rowOf(ORDER_COMPONENTS), ORDER_VALUES),
    );
  });

  describe('carousel', () => {
    const card = {
      components: [
        { type: 'HEADER', format: 'IMAGE' },
        { type: 'BODY', text: 'Card {{1}}' },
        {
          type: 'BUTTONS',
          buttons: [
            { type: 'QUICK_REPLY', text: 'More' },
            { type: 'URL', text: 'Open', url: 'https://x.co/{{1}}' },
          ],
        },
      ],
    };
    const row = rowOf(
      [
        { type: 'BODY', text: 'Our picks' },
        { type: 'CAROUSEL', cards: [card, card] },
      ],
      { templateType: 'CAROUSEL', category: 'MARKETING' },
    );
    const cardVars = (cardIndex: number): Var[] => [
      { component: 'CARD_BODY', key: '1', cardIndex, value: `n${cardIndex}` },
      {
        component: 'CARD_BUTTON',
        key: '1',
        cardIndex,
        buttonIndex: 1,
        value: `p${cardIndex}`,
      },
    ];

    it('compiles every card with its own index, media, body and buttons', () => {
      const out = compileSendComponents(
        row,
        valuesOf([...cardVars(0), ...cardVars(1)], {
          cards: [
            { cardIndex: 0, media: { link: 'https://cdn.x/0.jpg' } },
            { cardIndex: 1, media: { link: 'https://cdn.x/1.jpg' } },
          ],
        }),
      );
      expect(out.issues).toEqual([]);
      const carousel = out.components.find((c) => c.type === 'carousel') as {
        cards: { card_index: number; components: unknown[] }[];
      };
      expect(carousel.cards).toHaveLength(2);
      expect(carousel.cards[1].card_index).toBe(1);
      expect(carousel.cards[1].components).toEqual([
        {
          type: 'header',
          parameters: [
            { type: 'image', image: { link: 'https://cdn.x/1.jpg' } },
          ],
        },
        { type: 'body', parameters: [{ type: 'text', text: 'n1' }] },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '0',
          parameters: [{ type: 'payload', payload: 'More' }],
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '1',
          parameters: [{ type: 'text', text: 'p1' }],
        },
      ]);
    });

    it('requires media for every card (path cards.1.media)', () => {
      const out = compileSendComponents(
        row,
        valuesOf([...cardVars(0), ...cardVars(1)], {
          cards: [{ cardIndex: 0, media: { link: 'https://cdn.x/0.jpg' } }],
        }),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({
          path: 'cards.1.media',
          rule: 'value.required',
        }),
      ]);
    });
  });

  describe('limited-time offer', () => {
    const lto = rowOf(
      [
        { type: 'HEADER', format: 'IMAGE' },
        {
          type: 'LIMITED_TIME_OFFER',
          limited_time_offer: { text: 'Ends soon', has_expiration: true },
        },
        { type: 'BODY', text: 'Big deal' },
        { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', example: 'SAVE' }] },
      ],
      { templateType: 'OTHER', category: 'MARKETING' },
    );
    const media = { media: { link: 'https://cdn.x/a.jpg' } };

    it('sends the expiry as epoch milliseconds, and the code', () => {
      const out = compileSendComponents(
        lto,
        valuesOf([], {
          header: media,
          ltoExpiresAt: '2026-12-20T18:00:00.000Z',
          copyCode: 'SAVE20',
        }),
      );
      expect(out.issues).toEqual([]);
      expect(out.components).toContainEqual({
        type: 'limited_time_offer',
        parameters: [
          {
            type: 'limited_time_offer',
            limited_time_offer: { expiration_time_ms: 1797789600000 },
          },
        ],
      });
      expect(out.components).toContainEqual({
        type: 'button',
        sub_type: 'copy_code',
        index: '0',
        parameters: [{ type: 'coupon_code', coupon_code: 'SAVE20' }],
      });
    });

    it('requires the expiry when the offer has one', () => {
      const out = compileSendComponents(
        lto,
        valuesOf([], { header: media, copyCode: 'SAVE20' }),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({
          path: 'ltoExpiresAt',
          rule: 'value.required',
        }),
      ]);
    });

    it('caps the code of an offer at 15 characters', () => {
      const out = compileSendComponents(
        lto,
        valuesOf([], {
          header: media,
          ltoExpiresAt: '2026-12-20T18:00:00.000Z',
          copyCode: 'ABCDEFGHIJKLMNOP',
        }),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({ path: 'copyCode', rule: 'value.format' }),
      ]);
    });
  });

  describe('copy code outside an offer', () => {
    const withButton = (button: Record<string, unknown>, over = {}) =>
      rowOf(
        [
          { type: 'BODY', text: 'Your code' },
          { type: 'BUTTONS', buttons: [button] },
        ],
        { category: 'MARKETING', ...over },
      );
    const row = withButton({ type: 'COPY_CODE', example: 'SAVE' });
    const copyCodeButton = (code: string) => ({
      type: 'button',
      sub_type: 'copy_code',
      index: '0',
      parameters: [{ type: 'coupon_code', coupon_code: code }],
    });
    const asking = specOf({
      buttons: [{ type: 'COPY_CODE', example: 'SAVE', whenSending: 'ask' }],
    });

    it('sends the template’s own code when none is given', () => {
      const out = compileSendComponents(row, valuesOf([]));
      expect(out.issues).toEqual([]);
      expect(out.components).toEqual([copyCodeButton('SAVE')]);
    });

    it('sends the template’s own code when the given one is blank', () => {
      const out = compileSendComponents(row, valuesOf([], { copyCode: '  ' }));
      expect(out.components).toEqual([copyCodeButton('SAVE')]);
    });

    it('reads the example of a stored array form too', () => {
      const out = compileSendComponents(
        withButton({ type: 'COPY_CODE', example: ['SAVE5'] }),
        valuesOf([]),
      );
      expect(out.components).toEqual([copyCodeButton('SAVE5')]);
    });

    it('lets an explicit code win over the template’s own', () => {
      const out = compileSendComponents(
        row,
        valuesOf([], { copyCode: 'OTHER1' }),
      );
      expect(out.components).toEqual([copyCodeButton('OTHER1')]);
    });

    it('requires the code when the template asks for it each time', () => {
      const out = compileSendComponents(
        withButton({ type: 'COPY_CODE', example: 'SAVE' }, { spec: asking }),
        valuesOf([]),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({ path: 'copyCode', rule: 'value.required' }),
      ]);
    });

    it('requires the code when the stored button has no example', () => {
      const out = compileSendComponents(
        withButton({ type: 'COPY_CODE' }),
        valuesOf([]),
      );
      expect(out.issues).toEqual([
        expect.objectContaining({ path: 'copyCode', rule: 'value.required' }),
      ]);
    });

    it('allows up to 20 characters', () => {
      const ok = compileSendComponents(
        row,
        valuesOf([], { copyCode: 'A'.repeat(20) }),
      );
      expect(ok.issues).toEqual([]);
      const tooLong = compileSendComponents(
        row,
        valuesOf([], { copyCode: 'A'.repeat(21) }),
      );
      expect(tooLong.issues[0]).toMatchObject({
        path: 'copyCode',
        rule: 'value.format',
      });
    });
  });

  it('sends the code of an AUTHENTICATION template in the body and the OTP button', () => {
    const out = compileSendComponents(
      rowOf(
        [
          { type: 'BODY', add_security_recommendation: true },
          {
            type: 'BUTTONS',
            buttons: [
              {
                type: 'URL',
                text: 'Copy code',
                url: 'https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp{{1}}',
              },
            ],
          },
        ],
        { category: 'AUTHENTICATION', templateType: 'OTP' },
      ),
      valuesOf([body('1', '123456')]),
    );
    expect(out.issues).toEqual([]);
    expect(out.components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: '123456' }] },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: '123456' }],
      },
    ]);
  });

  it('sends a FLOW button with the unused token, and nothing for a CATALOG button', () => {
    const flow = compileSendComponents(
      rowOf(
        [
          { type: 'BODY', text: 'Book a table' },
          {
            type: 'BUTTONS',
            buttons: [
              {
                type: 'FLOW',
                text: 'Book',
                flow_id: '1',
                flow_action: 'NAVIGATE',
              },
            ],
          },
        ],
        { templateType: 'FLOW' },
      ),
      valuesOf([]),
    );
    expect(flow.components).toEqual([
      {
        type: 'button',
        sub_type: 'flow',
        index: '0',
        parameters: [{ type: 'action', action: { flow_token: 'unused' } }],
      },
    ]);
    const catalog = compileSendComponents(
      rowOf(
        [
          { type: 'BODY', text: 'Our shop' },
          {
            type: 'BUTTONS',
            buttons: [{ type: 'CATALOG', text: 'View catalog' }],
          },
        ],
        { templateType: 'CATALOG' },
      ),
      valuesOf([]),
    );
    expect(catalog.components).toEqual([]);
  });
});

describe('renderTemplateMessage', () => {
  it('renders the order_confirmation message and its metadata', () => {
    const out = renderTemplateMessage(rowOf(ORDER_COMPONENTS), ORDER_VALUES);
    expect(out.text).toBe(
      'Your order is confirmed\nHi Amy, thanks for your order #1042. We’ll message you when it’s ready for pickup.\nDaybreak Coffee · Elm St',
    );
    expect(out.meta).toEqual({
      templateId: 'tpl-1',
      name: 'order_confirmation',
      language: 'en_US',
      category: 'UTILITY',
      header: { kind: 'text', text: 'Your order is confirmed' },
      body: 'Hi Amy, thanks for your order #1042. We’ll message you when it’s ready for pickup.',
      footer: 'Daybreak Coffee · Elm St',
      buttons: [{ type: 'URL', text: 'Track order' }],
    });
  });

  it('puts the link sent in meta.header, and labels a copy-code button', () => {
    const out = renderTemplateMessage(
      rowOf([
        { type: 'HEADER', format: 'DOCUMENT' },
        { type: 'BODY', text: 'Invoice' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'COPY_CODE', example: 'X' }],
        },
      ]),
      valuesOf([], {
        header: {
          media: { link: 'https://cdn.x/i.pdf', filename: 'invoice.pdf' },
        },
      }),
    );
    expect(out.text).toBe('Invoice');
    expect(out.meta.header).toEqual({
      kind: 'document',
      url: 'https://cdn.x/i.pdf',
      filename: 'invoice.pdf',
    });
    expect(out.meta.buttons).toEqual([
      { type: 'COPY_CODE', text: 'Copy code' },
    ]);
    expect(out.meta.footer).toBeNull();
  });

  it('stores the language in Meta’s form', () => {
    const out = renderTemplateMessage(
      rowOf([{ type: 'BODY', text: 'Hi' }], { language: 'en-US' }),
      valuesOf([]),
    );
    expect(out.meta.language).toBe('en_US');
  });
});

describe('sendSupport', () => {
  it('says mpm for a CATALOG template with an MPM button', () => {
    expect(
      sendSupport(
        rowOf(
          [
            { type: 'HEADER', format: 'TEXT', text: 'Picks' },
            { type: 'BODY', text: 'Our picks' },
            { type: 'BUTTONS', buttons: [{ type: 'MPM', text: 'View items' }] },
          ],
          { templateType: 'CATALOG' },
        ),
      ),
    ).toBe('mpm');
  });

  it('is ok for a CATALOG template with a catalog button', () => {
    expect(
      sendSupport(
        rowOf(
          [
            { type: 'BODY', text: 'Shop' },
            {
              type: 'BUTTONS',
              buttons: [{ type: 'CATALOG', text: 'View catalog' }],
            },
          ],
          { templateType: 'CATALOG' },
        ),
      ),
    ).toBe('ok');
  });

  it('is ok for an OTHER template that is a limited-time offer', () => {
    expect(
      sendSupport(
        rowOf(
          [
            {
              type: 'LIMITED_TIME_OFFER',
              limited_time_offer: { text: 'Soon', has_expiration: true },
            },
            { type: 'BODY', text: 'Deal' },
          ],
          { templateType: 'OTHER' },
        ),
      ),
    ).toBe('ok');
  });

  it('is unsupported for an OTHER product carousel', () => {
    expect(
      sendSupport(
        rowOf(
          [
            { type: 'BODY', text: 'Products' },
            {
              type: 'CAROUSEL',
              cards: [
                { components: [{ type: 'HEADER', format: 'PRODUCT' }] },
                { components: [{ type: 'HEADER', format: 'PRODUCT' }] },
              ],
            },
          ],
          { templateType: 'OTHER' },
        ),
      ),
    ).toBe('unsupported');
  });

  it('is ok for a plain template', () => {
    expect(sendSupport(rowOf(ORDER_COMPONENTS))).toBe('ok');
  });

  describe('a row from before migration 0109 (template_type NULL)', () => {
    const legacy = (components: unknown[], over: Partial<SendableRow> = {}) =>
      rowOf(components, { templateType: null, spec: null, ...over });

    it('reads a plain text template as DEFAULT and ok', () => {
      const row = legacy(ORDER_COMPONENTS);
      expect(effectiveTemplateType(row)).toBe('DEFAULT');
      expect(sendSupport(row)).toBe('ok');
    });

    it('says mpm for a multi-product catalog template', () => {
      const row = legacy(
        [
          { type: 'HEADER', format: 'TEXT', text: 'Picks' },
          { type: 'BODY', text: 'Our picks' },
          { type: 'BUTTONS', buttons: [{ type: 'MPM', text: 'View items' }] },
        ],
        { category: 'MARKETING' },
      );
      expect(effectiveTemplateType(row)).toBe('CATALOG');
      expect(sendSupport(row)).toBe('mpm');
    });

    it('is unsupported for a product carousel', () => {
      const row = legacy([
        { type: 'BODY', text: 'Products' },
        {
          type: 'CAROUSEL',
          cards: [
            { components: [{ type: 'HEADER', format: 'PRODUCT' }] },
            { components: [{ type: 'HEADER', format: 'PRODUCT' }] },
          ],
        },
      ]);
      expect(effectiveTemplateType(row)).toBe('OTHER');
      expect(sendSupport(row)).toBe('unsupported');
    });

    it('keeps a limited-time offer sendable', () => {
      expect(
        sendSupport(
          legacy([
            {
              type: 'LIMITED_TIME_OFFER',
              limited_time_offer: { text: 'Soon', has_expiration: true },
            },
            { type: 'BODY', text: 'Deal' },
          ]),
        ),
      ).toBe('ok');
    });

    it('prefers a stored spec type over parsing', () => {
      const row = legacy(ORDER_COMPONENTS, {
        spec: specOf({ type: 'CAROUSEL' }),
      });
      expect(effectiveTemplateType(row)).toBe('CAROUSEL');
    });
  });
});

describe('countAskInputs', () => {
  const variable = (
    key: string,
    fillFrom: TemplateSpec['variables'][number]['fillFrom'],
  ): TemplateSpec['variables'][number] => ({
    component: 'BODY',
    key,
    sample: 's',
    fillFrom,
  });
  const docHeader = (whenSending: 'template_file' | 'ask') =>
    ({ format: 'DOCUMENT', sample: null, whenSending }) as const;

  it('counts the document header, and {{2}}, but not the contact’s first name', () => {
    const spec = specOf({
      header: docHeader('ask'),
      variables: [
        variable('1', { kind: 'contact.first_name' }),
        variable('2', { kind: 'ask' }),
      ],
    });
    expect(countAskInputs(rowOf([], { spec }))).toBe(2);
  });

  it('is 0 when everything is filled from the contact or the template', () => {
    const spec = specOf({
      header: docHeader('template_file'),
      variables: [
        variable('1', { kind: 'contact.first_name' }),
        variable('2', { kind: 'contact.phone' }),
      ],
    });
    expect(countAskInputs(rowOf([], { spec }))).toBe(0);
  });

  it('counts a location header that asks, and a card that asks', () => {
    const card = (whenSending: 'template_file' | 'ask') => ({
      header: { format: 'IMAGE' as const, sample: null, whenSending },
      body: null,
      buttons: [],
    });
    const spec = specOf({
      header: { format: 'LOCATION', whenSending: { kind: 'ask' } },
      carousel: { cards: [card('ask'), card('template_file')] },
    });
    expect(countAskInputs(rowOf([], { spec }))).toBe(2);
  });

  it('counts a COPY_CODE only when it asks or has no stored code', () => {
    const stored = (example?: string) => [
      {
        type: 'BUTTONS',
        buttons: [
          example === undefined
            ? { type: 'COPY_CODE' }
            : { type: 'COPY_CODE', example },
        ],
      },
    ];
    const asks = specOf({
      buttons: [{ type: 'COPY_CODE', example: 'X', whenSending: 'ask' }],
    });
    const fixed = specOf({
      buttons: [
        { type: 'COPY_CODE', example: 'X', whenSending: 'template_code' },
      ],
    });
    const unset = specOf({ buttons: [{ type: 'COPY_CODE', example: 'X' }] });
    expect(countAskInputs(rowOf(stored('X'), { spec: asks }))).toBe(1);
    expect(countAskInputs(rowOf(stored('X'), { spec: fixed }))).toBe(0);
    expect(countAskInputs(rowOf(stored('X'), { spec: unset }))).toBe(0);
    // Nothing stored to send: the agent has to type it.
    expect(countAskInputs(rowOf(stored(), { spec: unset }))).toBe(1);
  });

  it('without a spec, a COPY_CODE counts only when no code is stored', () => {
    const buttons = (button: Record<string, unknown>) => [
      { type: 'BUTTONS', buttons: [button] },
    ];
    expect(
      countAskInputs(
        rowOf(buttons({ type: 'COPY_CODE', example: 'SAVE' }), {
          templateType: 'OTHER',
        }),
      ),
    ).toBe(0);
    expect(
      countAskInputs(
        rowOf(buttons({ type: 'COPY_CODE' }), { templateType: 'OTHER' }),
      ),
    ).toBe(1);
  });

  it('without a spec, counts every variable, a media header, and the offer', () => {
    const row = rowOf(
      [
        { type: 'HEADER', format: 'IMAGE' },
        {
          type: 'LIMITED_TIME_OFFER',
          limited_time_offer: { text: 'Soon', has_expiration: true },
        },
        { type: 'BODY', text: 'Hi {{1}}, {{2}}' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'URL', text: 'Go', url: 'https://x.co/{{1}}' }],
        },
      ],
      { templateType: 'OTHER' },
    );
    // header image 1 + two body variables 2 + URL suffix 1 + offer 1
    expect(countAskInputs(row)).toBe(5);
  });
});

describe('media link hardening', () => {
  const IMAGE = rowOf([
    { type: 'HEADER', format: 'IMAGE' },
    { type: 'BODY', text: 'Look' },
  ]);
  const DOCUMENT = rowOf([
    { type: 'HEADER', format: 'DOCUMENT' },
    { type: 'BODY', text: 'Invoice' },
  ]);
  const withLink = (link: string, filename?: string) =>
    valuesOf([], { header: { media: { link, filename } } });

  it.each([
    ['http', 'http://cdn.example.com/a.jpg'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a data: URL', 'data:image/png;base64,AAAA'],
    ['a loopback IPv4 host', 'https://127.0.0.1/x'],
    ['a loopback IPv6 host', 'https://[::1]/x'],
    ['credentials', 'https://user:pw@host.example.com/x'],
    ['a private IPv4 host', 'https://10.0.0.5/x'],
    ['a 192.168 host', 'https://192.168.1.9/x'],
    ['a 172.16 host', 'https://172.16.0.1/x'],
    ['a link-local host', 'https://169.254.169.254/latest'],
    ['a CGNAT host', 'https://100.64.0.1/x'],
    ['a unique-local IPv6 host', 'https://[fc00::1]/x'],
    ['a link-local IPv6 host', 'https://[fe80::1]/x'],
    ['localhost', 'https://localhost/x'],
    ['localhost with a trailing dot', 'https://localhost./x'],
    ['a .localhost subdomain with a trailing dot', 'https://app.localhost./x'],
    ['a loopback IPv4 host with a trailing dot', 'https://127.0.0.1./x'],
    ['localhost with stacked trailing dots', 'https://localhost../x'],
    [
      'a .localhost subdomain with stacked trailing dots',
      'https://app.localhost.../x',
    ],
    [
      'a loopback IPv4 host with stacked trailing dots',
      'https://127.0.0.1../x',
    ],
    ['not a URL', 'not a url'],
  ])('refuses %s in a header (value.format at header)', (_label, link) => {
    const out = compileSendComponents(IMAGE, withLink(link));
    expect(out.issues).toEqual([
      expect.objectContaining({ path: 'header', rule: 'value.format' }),
    ]);
    expect(out.components).toEqual([]);
  });

  it('refuses an unsafe link on a card (value.format at cards.1.media)', () => {
    const card = {
      components: [{ type: 'HEADER', format: 'IMAGE' }],
    };
    const row = rowOf(
      [
        { type: 'BODY', text: 'Picks' },
        { type: 'CAROUSEL', cards: [card, card] },
      ],
      { templateType: 'CAROUSEL', category: 'MARKETING' },
    );
    const out = compileSendComponents(
      row,
      valuesOf([], {
        cards: [
          { cardIndex: 0, media: { link: 'https://cdn.example.com/0.jpg' } },
          { cardIndex: 1, media: { link: 'javascript:alert(1)' } },
        ],
      }),
    );
    expect(out.issues).toEqual([
      expect.objectContaining({ path: 'cards.1.media', rule: 'value.format' }),
    ]);
  });

  it('accepts a public https link and sends and stores its normalised href', () => {
    const values = withLink(' https://CDN.example.com/a b.jpg ');
    const out = compileSendComponents(IMAGE, values);
    expect(out.issues).toEqual([]);
    expect(out.components[0]).toEqual({
      type: 'header',
      parameters: [
        { type: 'image', image: { link: 'https://cdn.example.com/a%20b.jpg' } },
      ],
    });
    expect(renderTemplateMessage(IMAGE, values).meta.header).toEqual({
      kind: 'image',
      url: 'https://cdn.example.com/a%20b.jpg',
    });
  });

  it('keeps a plain public link as it is', () => {
    const out = compileSendComponents(
      IMAGE,
      withLink('https://cdn.example.com/a.jpg'),
    );
    expect(out.components[0]).toEqual({
      type: 'header',
      parameters: [
        { type: 'image', image: { link: 'https://cdn.example.com/a.jpg' } },
      ],
    });
  });

  it('strips path separators from a document filename', () => {
    const values = withLink(
      'https://cdn.example.com/i.pdf',
      '../../etc/passwd',
    );
    const out = compileSendComponents(DOCUMENT, values);
    expect(out.components[0]).toEqual({
      type: 'header',
      parameters: [
        {
          type: 'document',
          document: {
            link: 'https://cdn.example.com/i.pdf',
            filename: '....etcpasswd',
          },
        },
      ],
    });
    expect(renderTemplateMessage(DOCUMENT, values).meta.header).toEqual({
      kind: 'document',
      url: 'https://cdn.example.com/i.pdf',
      filename: '....etcpasswd',
    });
  });

  it('strips backslashes and control characters from a filename', () => {
    const out = compileSendComponents(
      DOCUMENT,
      withLink('https://cdn.example.com/i.pdf', ' a\\b\u0000c\nd.pdf '),
    );
    expect(out.components[0]).toMatchObject({
      parameters: [{ document: { filename: 'abcd.pdf' } }],
    });
  });

  it('caps a long filename at 240 characters', () => {
    const out = compileSendComponents(
      DOCUMENT,
      withLink('https://cdn.example.com/i.pdf', 'a'.repeat(300)),
    );
    const header = out.components[0] as {
      parameters: { document: { filename: string } }[];
    };
    expect(header.parameters[0].document.filename).toBe('a'.repeat(240));
  });

  it('drops a filename that is empty after cleaning', () => {
    const out = compileSendComponents(
      DOCUMENT,
      withLink('https://cdn.example.com/i.pdf', ' / \\ '),
    );
    expect(out.components[0]).toEqual({
      type: 'header',
      parameters: [
        {
          type: 'document',
          document: { link: 'https://cdn.example.com/i.pdf' },
        },
      ],
    });
  });
});

describe('review minors of Task 2', () => {
  it('sends positional parameters by ascending number, not by first appearance', () => {
    const out = compileSendComponents(
      rowOf([{ type: 'BODY', text: 'Order {{2}} for {{1}}' }]),
      valuesOf([body('2', 'v2'), body('1', 'v1')]),
    );
    expect(out.issues).toEqual([]);
    expect(out.components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'v1' },
          { type: 'text', text: 'v2' },
        ],
      },
    ]);
  });

  it('keeps a NAMED template in the order the names appear', () => {
    const out = compileSendComponents(
      rowOf([{ type: 'BODY', text: '{{b}} then {{a}}' }], {
        parameterFormat: 'NAMED',
      }),
      valuesOf([body('a', 'A'), body('b', 'B')]),
    );
    expect(out.components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', parameter_name: 'b', text: 'B' },
          { type: 'text', parameter_name: 'a', text: 'A' },
        ],
      },
    ]);
  });

  it('treats a null buttonIndex and cardIndex like an absent one', () => {
    const out = compileSendComponents(
      rowOf([
        { type: 'HEADER', format: 'TEXT', text: 'Hi {{1}}' },
        { type: 'BODY', text: 'Order {{1}}' },
      ]),
      valuesOf([
        {
          component: 'HEADER',
          key: '1',
          value: 'Amy',
          buttonIndex: null,
          cardIndex: null,
        } as unknown as Var,
        {
          component: 'BODY',
          key: '1',
          value: '#7',
          buttonIndex: null,
          cardIndex: null,
        } as unknown as Var,
      ]),
    );
    expect(out.issues).toEqual([]);
    expect(out.components).toEqual([
      { type: 'header', parameters: [{ type: 'text', text: 'Amy' }] },
      { type: 'body', parameters: [{ type: 'text', text: '#7' }] },
    ]);
  });

  describe('countAskInputs and a limited-time offer', () => {
    const offer = (hasExpiration: boolean) => ({
      type: 'LIMITED_TIME_OFFER',
      limited_time_offer: { text: 'Soon', has_expiration: hasExpiration },
    });

    it('counts the offer only when it has an expiration (no spec)', () => {
      expect(
        countAskInputs(rowOf([offer(true)], { templateType: 'OTHER' })),
      ).toBe(1);
      expect(
        countAskInputs(rowOf([offer(false)], { templateType: 'OTHER' })),
      ).toBe(0);
    });

    it('counts the offer only when it has an expiration (with a spec)', () => {
      const spec = specOf({});
      expect(countAskInputs(rowOf([offer(true)], { spec }))).toBe(1);
      expect(countAskInputs(rowOf([offer(false)], { spec }))).toBe(0);
    });
  });
});
