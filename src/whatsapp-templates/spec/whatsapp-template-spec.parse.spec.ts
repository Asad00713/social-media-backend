import type {
  MediaRef,
  TemplateSpec,
  VariableSpec,
} from '../types/template-spec.types';
import {
  GOLDEN_TEMPLATES,
  type GoldenTemplate,
} from './__fixtures__/golden-templates';
import { checkSpecShape } from './spec-shape';
import {
  extractVariables,
  mergeLocalFields,
  normaliseLanguage,
  parseComponents,
  upperEnum,
  type MetaTemplateInput,
} from './whatsapp-template-spec';

function fixture(id: string): GoldenTemplate {
  const found = GOLDEN_TEMPLATES.find((g) => g.id === id);
  if (!found) throw new Error(`No golden template ${id}`);
  return found;
}

const C1 = fixture('C1');
const C1c = fixture('C1c');
const C1d = fixture('C1d');
const C5 = fixture('C5');
const C6 = fixture('C6');
const C9_ONE_TAP = fixture('C9_ONE_TAP');

/** The keys that hold Meta enums; texts stay as they are. */
const ENUM_KEYS = new Set([
  'category',
  'parameter_format',
  'type',
  'format',
  'otp_type',
  'icon',
]);

function lowercased(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(lowercased);
  if (typeof v === 'object' && v !== null)
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        k,
        ENUM_KEYS.has(k) && typeof x === 'string'
          ? x.toLowerCase()
          : lowercased(x),
      ]),
    );
  return v;
}

const LIB_REF: MediaRef = {
  source: 'library',
  mediaItemId: 'media-1',
  url: 'https://cdn.example/weekend-box.jpg',
  name: 'weekend-box.jpg',
  mimeType: 'image/jpeg',
  sizeBytes: 412_000,
  width: 1080,
  height: 1080,
  folderName: 'Products',
};

/** The stored spec as the builder left it: one fill-from, a header file choice, a dismissed hint. */
function withFill(
  spec: TemplateSpec,
  fill: Pick<VariableSpec, 'component' | 'key' | 'fillFrom'>,
  header: { whenSending: 'template_file' | 'ask'; sample: MediaRef | null },
  hint: string,
): TemplateSpec {
  const h = spec.header;
  return {
    ...spec,
    variables: spec.variables.map((v) =>
      v.component === fill.component && v.key === fill.key
        ? { ...v, fillFrom: fill.fillFrom }
        : v,
    ),
    header:
      h !== null && h.format !== 'TEXT' && h.format !== 'LOCATION'
        ? { ...h, ...header }
        : h,
    categoryHintDismissedFor: hint,
  };
}

function marketing(components: unknown[], parameter_format?: string) {
  return parseComponents({
    category: 'MARKETING',
    parameter_format,
    components,
  });
}

describe('parseComponents', () => {
  it.each(GOLDEN_TEMPLATES.map((g) => [g.id, g] as const))(
    '%s parses to its golden spec',
    (_id, g) =>
      expect(parseComponents(g.meta)).toEqual({ type: g.type, spec: g.spec }),
  );

  it.each(
    GOLDEN_TEMPLATES.filter((g) => g.spec !== null).map(
      (g) => [g.id, g] as const,
    ),
  )('%s reads lower-case enums the same', (_id, g) =>
    expect(parseComponents(lowercased(g.meta) as MetaTemplateInput)).toEqual({
      type: g.type,
      spec: g.spec,
    }),
  );

  it('reads lower-case enums the same for an OTP sent back as OTP', () => {
    const meta = lowercased({
      category: 'AUTHENTICATION',
      components: [
        { type: 'BODY', add_security_recommendation: false },
        {
          type: 'BUTTONS',
          buttons: [
            {
              type: 'OTP',
              otp_type: 'ZERO_TAP',
              text: 'Copy code',
              autofill_text: 'Fill in',
              zero_tap_terms_accepted: true,
              supported_apps: [
                {
                  package_name: 'co.daybreak.app',
                  signature_hash: 'K8a/AZ3cl2r',
                },
              ],
            },
          ],
        },
      ],
    }) as MetaTemplateInput;
    expect(parseComponents(meta).spec!.otp).toEqual({
      deliveryType: 'ZERO_TAP',
      supportedApps: [
        { packageName: 'co.daybreak.app', signatureHash: 'K8a/AZ3cl2r' },
      ],
      zeroTapTermsAccepted: true,
      addSecurityRecommendation: false,
      codeExpirationMinutes: null,
      buttonText: 'Fill in',
    });
  });

  it('an OTP returned as URL maps back to OTP with its apps', () =>
    expect(parseComponents(C9_ONE_TAP.meta).spec!.otp).toMatchObject({
      deliveryType: 'ONE_TAP',
      supportedApps: [
        { packageName: 'co.daybreak.app', signatureHash: 'K8a/AZ3cl2r' },
      ],
    }));

  it('keeps a raw + in a signature hash (no form decoding)', () => {
    const parsed = parseComponents({
      category: 'AUTHENTICATION',
      components: [
        { type: 'BODY' },
        {
          type: 'BUTTONS',
          buttons: [
            {
              type: 'URL',
              text: 'Copy code',
              url: 'https://www.whatsapp.com/otp/code/?otp_type=ONE_TAP&package_name=co.daybreak.app&signature_hash=K8a+AZ3cl2r',
            },
          ],
        },
      ],
    });
    expect(parsed.spec!.otp!.supportedApps).toEqual([
      { packageName: 'co.daybreak.app', signatureHash: 'K8a+AZ3cl2r' },
    ]);
    expect(parsed.spec!.ttlSeconds).toBeNull();
  });

  it.each(['LTO', 'PRODUCT_CAROUSEL', 'SPM'])(
    '%s is OTHER with no spec',
    (id) =>
      expect(parseComponents(fixture(id).meta)).toEqual({
        type: 'OTHER',
        spec: null,
      }),
  );

  it.each([
    ['an unknown header format', [{ type: 'HEADER', format: 'GIF' }]],
    [
      'an ORDER_DETAILS button',
      [{ type: 'BUTTONS', buttons: [{ type: 'ORDER_DETAILS', text: 'Pay' }] }],
    ],
    ['an unknown component', [{ type: 'BODY', text: 'Hi' }, { type: 'NEW' }]],
    ['a repeated component', [{ type: 'BODY' }, { type: 'BODY' }]],
    [
      'two type-making parts',
      [
        { type: 'BODY', text: 'Hi' },
        { type: 'CALL_PERMISSION_REQUEST' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'FLOW', text: 'Go', flow_id: '1' }],
        },
      ],
    ],
    [
      'a catalogue button beside another button',
      [
        { type: 'BODY', text: 'Hi' },
        {
          type: 'BUTTONS',
          buttons: [
            { type: 'CATALOG', text: 'View catalog' },
            { type: 'QUICK_REPLY', text: 'Stop' },
          ],
        },
      ],
    ],
    [
      'an OTP button outside Authentication',
      [
        { type: 'BODY', text: 'Hi' },
        { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] },
      ],
    ],
  ])('%s is OTHER', (_label, components) =>
    expect(marketing(components)).toEqual({ type: 'OTHER', spec: null }),
  );

  it('a category/type pair outside ALLOWED_TYPES is OTHER', () =>
    expect(parseComponents({ ...C5.meta, category: 'UTILITY' })).toEqual({
      type: 'OTHER',
      spec: null,
    }));

  it('never throws on garbage', () =>
    expect(
      parseComponents({
        category: 'X',
        components: [null, 3, { type: 'BODY' }],
      } as never).type,
    ).toBe('OTHER'));

  it.each([
    ['null', null],
    ['components not a list', { category: 'MARKETING', components: 'BODY' }],
    ['a null component', { category: 'MARKETING', components: [null] }],
    [
      'buttons not a list',
      { category: 'MARKETING', components: [{ type: 'BUTTONS', buttons: 1 }] },
    ],
  ])('never throws on %s', (_label, input) =>
    expect(parseComponents(input as never)).toEqual({
      type: 'OTHER',
      spec: null,
    }),
  );

  it('a dynamic URL button yields a BUTTON variable at its index among all buttons', () => {
    const spec = parseComponents(C6.meta).spec!;
    expect(spec.buttons[0].type).toBe('QUICK_REPLY');
    expect(spec.variables.filter((v) => v.component === 'BUTTON')).toEqual([
      {
        component: 'BUTTON',
        key: '1',
        buttonIndex: 1,
        sample: '1042',
        fillFrom: { kind: 'ask' },
      },
    ]);
  });

  it('a URL example that does not start with the fixed part leaves the sample empty', () => {
    const spec = marketing([
      { type: 'BODY', text: 'Track it here, Sara.' },
      {
        type: 'BUTTONS',
        buttons: [
          {
            type: 'URL',
            text: 'Track',
            url: 'https://daybreak.co/o/{{1}}',
            example: ['1042'],
          },
        ],
      },
    ]).spec!;
    expect(spec.variables).toEqual([
      {
        component: 'BUTTON',
        key: '1',
        buttonIndex: 0,
        sample: '',
        fillFrom: { kind: 'ask' },
      },
    ]);
  });

  it('named params keep their names and samples', () => {
    const parsed = marketing(
      [
        {
          type: 'HEADER',
          format: 'TEXT',
          text: 'Hello {{first_name}}',
          example: {
            header_text_named_params: [
              { param_name: 'first_name', example: 'Pablo' },
            ],
          },
        },
        {
          type: 'BODY',
          text: 'Hi {{first_name}}, use {{discount_code}} today, {{first_name}}.',
          example: {
            body_text_named_params: [
              { param_name: 'first_name', example: 'Pablo' },
              { param_name: 'discount_code', example: 'WELCOME20' },
            ],
          },
        },
      ],
      'NAMED',
    );
    expect(parsed.spec!.parameterFormat).toBe('NAMED');
    expect(parsed.spec!.variables).toEqual([
      {
        component: 'HEADER',
        key: 'first_name',
        sample: 'Pablo',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'BODY',
        key: 'first_name',
        sample: 'Pablo',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'BODY',
        key: 'discount_code',
        sample: 'WELCOME20',
        fillFrom: { kind: 'ask' },
      },
    ]);
  });

  it('infers NAMED from the keys when parameter_format is absent', () =>
    expect(
      marketing([{ type: 'BODY', text: 'Hi {{first_name}}, welcome.' }]).spec!
        .parameterFormat,
    ).toBe('NAMED'));

  it('a missing sample is empty text', () =>
    expect(
      marketing([
        {
          type: 'BODY',
          text: 'Hi {{1}}, use {{2}} today.',
          example: { body_text: [['Sara']] },
        },
      ]).spec!.variables.map((v) => v.sample),
    ).toEqual(['Sara', '']));

  it('a media handle that is not an http(s) URL gives no sample', () =>
    expect(
      marketing([
        {
          type: 'HEADER',
          format: 'IMAGE',
          example: { header_handle: ['4::aW1hZ2UvanBlZw=='] },
        },
        { type: 'BODY', text: 'Hi there, the box is back.' },
      ]).spec!.header,
    ).toEqual({ format: 'IMAGE', sample: null, whenSending: 'template_file' }));

  it('card bodies and card URL buttons yield CARD_* variables with their card', () => {
    const spec = marketing([
      { type: 'BODY', text: 'Two drinks this week.' },
      {
        type: 'CAROUSEL',
        cards: ['latte', 'chai'].map((slug) => ({
          components: [
            {
              type: 'HEADER',
              format: 'VIDEO',
              example: { header_handle: [`https://x.example/${slug}.mp4`] },
            },
            {
              type: 'BODY',
              text: 'Try it, {{1}}.',
              example: { body_text: [[slug]] },
            },
            {
              type: 'BUTTONS',
              buttons: [
                { type: 'QUICK_REPLY', text: 'Later' },
                {
                  type: 'URL',
                  text: 'Order',
                  url: 'https://daybreak.co/menu/{{1}}',
                  example: [`https://daybreak.co/menu/${slug}`],
                },
              ],
            },
          ],
        })),
      },
    ]).spec!;
    expect(spec.variables).toEqual([
      {
        component: 'CARD_BODY',
        key: '1',
        cardIndex: 0,
        sample: 'latte',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'CARD_BUTTON',
        key: '1',
        buttonIndex: 1,
        cardIndex: 0,
        sample: 'latte',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'CARD_BODY',
        key: '1',
        cardIndex: 1,
        sample: 'chai',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'CARD_BUTTON',
        key: '1',
        buttonIndex: 1,
        cardIndex: 1,
        sample: 'chai',
        fillFrom: { kind: 'ask' },
      },
    ]);
  });

  it('a positional header variable takes its sample from header_text[0]', () =>
    expect(
      marketing([
        {
          type: 'HEADER',
          format: 'TEXT',
          text: 'Your order {{1}} is confirmed',
          example: { header_text: ['#1042'] },
        },
        {
          type: 'BODY',
          text: 'Hi {{1}}, we’ll message you when it’s ready.',
          example: { body_text: [['Sara']] },
        },
      ]).spec!.variables,
    ).toEqual([
      {
        component: 'HEADER',
        key: '1',
        sample: '#1042',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'BODY',
        key: '1',
        sample: 'Sara',
        fillFrom: { kind: 'ask' },
      },
    ]));

  it.each([
    ['a DATA_EXCHANGE Flow', { flow_action: 'data_exchange' }],
    [
      'a Flow with a navigate_screen',
      { flow_action: 'NAVIGATE', navigate_screen: 'BOOKING' },
    ],
  ])('%s is OTHER (compile would change how it opens)', (_label, extra) =>
    expect(
      marketing([
        { type: 'BODY', text: 'Book a table in a few taps.' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'FLOW', text: 'Book', flow_id: '42', ...extra }],
        },
      ]),
    ).toEqual({ type: 'OTHER', spec: null }),
  );

  it('reads flow_name when Meta returns it', () => {
    const button = marketing([
      { type: 'BODY', text: 'Book a table in a few taps.' },
      {
        type: 'BUTTONS',
        buttons: [
          {
            type: 'flow',
            text: 'Book',
            flow_id: 42,
            flow_name: 'Table booking',
            icon: 'promotion',
          },
        ],
      },
    ]).spec!.buttons[0];
    expect(button).toEqual({
      type: 'FLOW',
      text: 'Book',
      flowId: '42',
      flowName: 'Table booking',
      icon: 'PROMOTION',
    });
  });

  it('a copy-code button has no whenSending key after parse', () => {
    const button = marketing([
      { type: 'BODY', text: 'Your code is below, Sara.' },
      { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', example: ['BOX10'] }] },
    ]).spec!.buttons[0];
    expect(button).toStrictEqual({ type: 'COPY_CODE', example: 'BOX10' });
  });

  it('never sets a Marketing validity', () =>
    expect(
      parseComponents({ ...C1.meta, message_send_ttl_seconds: 86400 }).spec!
        .ttlSeconds,
    ).toBeNull());

  it('every golden spec passes the Task 4 shape check', () =>
    GOLDEN_TEMPLATES.filter((g) => g.spec).forEach((g) =>
      expect(checkSpecShape(g.spec).ok).toBe(true),
    ));

  it('the shape check’s rebuilt copy of every golden spec keeps every key', () =>
    GOLDEN_TEMPLATES.filter((g) => g.spec).forEach((g) => {
      const shape = checkSpecShape(g.spec);
      expect(shape.ok && shape.spec).toEqual(g.spec);
      expect(shape.ok && shape.spec).not.toBe(g.spec);
    }));
});

describe('mergeLocalFields', () => {
  it('returns the parsed spec unchanged when there is no previous one', () => {
    const parsed = C1c.spec!;
    expect(mergeLocalFields(parsed, null)).toBe(parsed);
  });

  it('mergeLocalFields keeps fill-from, header file choice, sample and hint hash', () => {
    const prev = withFill(
      C1c.spec!,
      {
        component: 'BODY',
        key: '1',
        fillFrom: { kind: 'contact.first_name' },
      },
      { whenSending: 'ask', sample: LIB_REF },
      'hash1',
    );
    const merged = mergeLocalFields(C1c.spec!, prev);
    expect(merged.variables.find((v) => v.key === '1')!.fillFrom).toEqual({
      kind: 'contact.first_name',
    });
    expect(merged.variables.find((v) => v.key === '2')!.fillFrom).toEqual({
      kind: 'ask',
    });
    expect(merged.header).toMatchObject({
      whenSending: 'ask',
      sample: LIB_REF,
    });
    expect(merged.categoryHintDismissedFor).toBe('hash1');
  });

  it('mergeLocalFields drops the old header choice when the format changed', () => {
    const prev = withFill(
      C1c.spec!,
      { component: 'BODY', key: '1', fillFrom: { kind: 'ask' } },
      { whenSending: 'ask', sample: LIB_REF },
      'hash1',
    );
    expect(mergeLocalFields(C1d.spec!, prev).header).toEqual(C1d.spec!.header);
  });

  it('matches a button variable on its buttonIndex too', () => {
    const parsed = C6.spec!;
    const prev: TemplateSpec = {
      ...parsed,
      variables: parsed.variables.map(
        (v): VariableSpec =>
          v.component === 'BUTTON'
            ? {
                ...v,
                fillFrom: { kind: 'same_as', component: 'BODY', key: '2' },
              }
            : v,
      ),
    };
    const moved: TemplateSpec = {
      ...parsed,
      variables: parsed.variables.map((v) =>
        v.component === 'BUTTON' ? { ...v, buttonIndex: 2 } : v,
      ),
    };
    expect(
      mergeLocalFields(parsed, prev).variables.find(
        (v) => v.component === 'BUTTON',
      )!.fillFrom,
    ).toEqual({ kind: 'same_as', component: 'BODY', key: '2' });
    expect(
      mergeLocalFields(moved, prev).variables.find(
        (v) => v.component === 'BUTTON',
      )!.fillFrom,
    ).toEqual({ kind: 'ask' });
  });

  it('keeps a card’s file choice when its media format matches', () => {
    const parsed = C5.spec!;
    const cards = parsed.carousel!.cards;
    const prev: TemplateSpec = {
      ...parsed,
      carousel: {
        cards: [
          {
            ...cards[0],
            header: { ...cards[0].header, whenSending: 'ask', sample: LIB_REF },
          },
          {
            ...cards[1],
            header: { format: 'VIDEO', sample: null, whenSending: 'ask' },
          },
        ],
      },
    };
    const merged = mergeLocalFields(parsed, prev).carousel!.cards;
    expect(merged[0].header).toEqual({
      format: 'IMAGE',
      sample: LIB_REF,
      whenSending: 'ask',
    });
    expect(merged[1].header).toEqual(cards[1].header);
  });

  it('replaces a stored Meta sample URL with the fresh one (signed URLs expire)', () => {
    const stale: MediaRef = {
      source: 'meta',
      url: 'https://scontent.whatsapp.net/v/old.jpg?oe=expired',
    };
    const prev = withFill(
      C1c.spec!,
      { component: 'BODY', key: '1', fillFrom: { kind: 'ask' } },
      { whenSending: 'ask', sample: stale },
      'hash1',
    );
    expect(mergeLocalFields(C1c.spec!, prev).header).toEqual({
      ...C1c.spec!.header,
      whenSending: 'ask',
    });

    const parsedCards = C5.spec!;
    const cards = parsedCards.carousel!.cards;
    const prevCards: TemplateSpec = {
      ...parsedCards,
      carousel: {
        cards: cards.map((card) => ({
          ...card,
          header: { ...card.header, sample: stale },
        })),
      },
    };
    expect(
      mergeLocalFields(parsedCards, prevCards).carousel!.cards.map(
        (card) => card.header.sample,
      ),
    ).toEqual(cards.map((card) => card.header.sample));
  });

  it.each([
    ['a library', LIB_REF],
    [
      'an upload',
      {
        source: 'upload',
        r2Key: 'wa/samples/weekend-box.jpg',
        url: 'https://r2.example/wa/samples/weekend-box.jpg',
        name: 'weekend-box.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 412_000,
      } satisfies MediaRef,
    ],
  ])('keeps %s sample over the fresh Meta URL', (_label, sample: MediaRef) => {
    const prev = withFill(
      C1c.spec!,
      { component: 'BODY', key: '1', fillFrom: { kind: 'ask' } },
      { whenSending: 'template_file', sample },
      'hash1',
    );
    expect(mergeLocalFields(C1c.spec!, prev).header).toMatchObject({
      sample,
    });

    const parsedCards = C5.spec!;
    const prevCards: TemplateSpec = {
      ...parsedCards,
      carousel: {
        cards: parsedCards.carousel!.cards.map((card) => ({
          ...card,
          header: { ...card.header, sample },
        })),
      },
    };
    expect(
      mergeLocalFields(parsedCards, prevCards).carousel!.cards.map(
        (card) => card.header.sample,
      ),
    ).toEqual([sample, sample]);
  });

  it('a stored spec without a sample takes the fresh Meta URL', () => {
    const prev = withFill(
      C1c.spec!,
      { component: 'BODY', key: '1', fillFrom: { kind: 'ask' } },
      { whenSending: 'template_file', sample: null },
      'hash1',
    );
    expect(mergeLocalFields(C1c.spec!, prev).header).toEqual(C1c.spec!.header);
  });

  it('mergeLocalFields keeps the copy-code "Ask when sending" choice', () => {
    const parsed = marketing([
      { type: 'BODY', text: 'Your code is below, Sara.' },
      { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', example: 'BOX10' }] },
    ]).spec!;
    expect('whenSending' in parsed.buttons[0]).toBe(false);
    const prev: TemplateSpec = {
      ...parsed,
      buttons: [{ type: 'COPY_CODE', example: 'BOX10', whenSending: 'ask' }],
    };
    expect(mergeLocalFields(parsed, prev).buttons).toEqual([
      { type: 'COPY_CODE', example: 'BOX10', whenSending: 'ask' },
    ]);
  });

  it('does not mutate either input', () => {
    const parsed = structuredClone(C1c.spec!);
    const prev = withFill(
      C1c.spec!,
      { component: 'BODY', key: '1', fillFrom: { kind: 'contact.phone' } },
      { whenSending: 'ask', sample: LIB_REF },
      'hash1',
    );
    const prevCopy = structuredClone(prev);
    mergeLocalFields(parsed, prev);
    expect(parsed).toEqual(C1c.spec);
    expect(prev).toEqual(prevCopy);
  });
});

describe('helpers', () => {
  it('normaliseLanguage', () =>
    expect(normaliseLanguage('en-US')).toBe('en_US'));

  it('upperEnum reads any case and refuses non-strings', () => {
    expect(upperEnum(' quick_reply ')).toBe('QUICK_REPLY');
    expect(upperEnum(3)).toBe('');
    expect(upperEnum(null)).toBe('');
  });

  it('extractVariables lists keys once, in order of first appearance', () =>
    expect(
      extractVariables('{{2}} then {{1}} and {{2}} again', 'BODY'),
    ).toEqual(['2', '1']));

  it('extractVariables on a button counts only the {{1}} suffix', () => {
    expect(
      extractVariables('https://daybreak.co/o/{{1}}', 'BUTTON', {
        buttonIndex: 0,
      }),
    ).toEqual(['1']);
    expect(
      extractVariables('https://daybreak.co/{{1}}/menu', 'BUTTON'),
    ).toEqual([]);
  });
});
