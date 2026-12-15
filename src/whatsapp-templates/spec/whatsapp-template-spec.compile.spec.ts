import { ALLOWED_TYPES } from '../lib/template-status';
import type {
  ButtonSpec,
  TemplateCategory,
  TemplateSpec,
  TemplateType,
  VariableSpec,
} from '../types/template-spec.types';
import {
  GOLDEN_COMPILE_CASES,
  stripLocal,
  type GoldenCompileCase,
} from './__fixtures__/golden-compile';
import { GOLDEN_TEMPLATES } from './__fixtures__/golden-templates';
import {
  compileSpec,
  emptySpecFor,
  parseComponents,
  type MediaHandles,
  type MetaCreateBody,
} from './whatsapp-template-spec';

type Obj = Record<string, unknown>;

function goldenCase(id: string): GoldenCompileCase {
  const found = GOLDEN_COMPILE_CASES.find((c) => c.id === id);
  if (!found) throw new Error(`No golden compile case ${id}`);
  return found;
}

/** A fake upload handle per media header and card, as submit would make them. */
function handlesFor(spec: TemplateSpec): MediaHandles {
  const header = spec.header;
  return {
    header:
      header !== null &&
      header.format !== 'TEXT' &&
      header.format !== 'LOCATION'
        ? `h-${header.format.toLowerCase()}`
        : undefined,
    cards: spec.carousel?.cards.map((_, i) => `h-card-${i}`),
  };
}

function urlWithSample(button: Obj): Obj {
  const url = typeof button.url === 'string' ? button.url : '';
  const example = button.example;
  if (
    button.type !== 'URL' ||
    !Array.isArray(example) ||
    !url.endsWith('{{1}}')
  )
    return button;
  return {
    ...button,
    example: [`${url.slice(0, -'{{1}}'.length)}${String(example[0])}`],
  };
}

function withButtonsAsReturned(components: unknown[]): Obj[] {
  return (components as Obj[]).map((c) => {
    if (c.type === 'BUTTONS' && Array.isArray(c.buttons))
      return { ...c, buttons: (c.buttons as Obj[]).map(urlWithSample) };
    if (c.type === 'CAROUSEL' && Array.isArray(c.cards))
      return {
        ...c,
        cards: (c.cards as Obj[]).map((card) => ({
          ...card,
          components: withButtonsAsReturned(card.components as unknown[]),
        })),
      };
    return c;
  });
}

/**
 * The one documented difference between what we send and what Meta's GET gives
 * back that parse depends on: a dynamic URL's example is sent as the suffix
 * (`['1042']`) and returned as the whole URL (`['https://daybreak.co/o/1042']`).
 * (The other one, OTP sent as `OTP` and returned as `URL`, parse reads in both
 * forms; BE-1's golden-templates.ts covers the `URL` form.)
 */
function asReturnedByMeta(body: MetaCreateBody): MetaCreateBody {
  return { ...body, components: withButtonsAsReturned(body.components) };
}

function roundTrip(body: MetaCreateBody): unknown {
  const parsed = parseComponents(asReturnedByMeta(body));
  expect(parsed.spec).not.toBeNull();
  return stripLocal(parsed.spec as TemplateSpec);
}

function componentsOf(body: MetaCreateBody, type: string): Obj[] {
  return (body.components as Obj[]).filter((c) => c.type === type);
}

function onlyButtonAt(body: MetaCreateBody, index: number): Obj {
  const [buttons] = componentsOf(body, 'BUTTONS');
  return (buttons.buttons as Obj[])[index];
}

function onlyButton(body: MetaCreateBody): Obj {
  return onlyButtonAt(body, 0);
}

/** The empty OTP spec with its otp settings changed. */
function otpSpecWith(
  patch: Partial<NonNullable<TemplateSpec['otp']>>,
): TemplateSpec {
  const spec = emptySpecFor('AUTHENTICATION', 'OTP');
  const otp = spec.otp as NonNullable<TemplateSpec['otp']>;
  return { ...spec, otp: { ...otp, ...patch } };
}

function variable(
  component: VariableSpec['component'],
  key: string,
  sample: string,
  extra: Partial<VariableSpec> = {},
): VariableSpec {
  return { component, key, sample, fillFrom: { kind: 'ask' }, ...extra };
}

function marketingSpec(patch: Partial<TemplateSpec>): TemplateSpec {
  return { ...emptySpecFor('MARKETING', 'DEFAULT'), ...patch };
}

describe('compileSpec — golden cases (spec §5.9)', () => {
  it.each(GOLDEN_COMPILE_CASES)('compiles $id', (f) => {
    expect(compileSpec(f.spec, f.handles)).toEqual(f.expected);
  });

  it.each(GOLDEN_COMPILE_CASES)('round-trips $id through parse', (f) => {
    expect(roundTrip(f.expected)).toEqual(stripLocal(f.spec));
  });

  it.each(GOLDEN_TEMPLATES.filter((g) => g.spec !== null))(
    'BE-1 fixture $id survives compile → parse',
    (g) => {
      const spec = g.spec as TemplateSpec;
      expect(roundTrip(compileSpec(spec, handlesFor(spec)))).toEqual(
        stripLocal(spec),
      );
    },
  );

  it('sends a dynamic URL example as the suffix; Meta returns the whole URL, which is what parse reads', () => {
    const f = goldenCase('C1-dyn');
    const body = compileSpec(f.spec, f.handles);
    expect(onlyButtonAt(body, 1)).toEqual({
      type: 'URL',
      text: 'Order now',
      url: 'https://daybreak.co/o/{{1}}',
      example: ['1042'],
    });
    // Documented gap: parse reads a suffix-only example (our create shape) as an empty sample.
    const raw = parseComponents(body).spec as TemplateSpec;
    expect(raw.variables.find((v) => v.component === 'BUTTON')?.sample).toBe(
      '',
    );
    const returned = parseComponents(asReturnedByMeta(body))
      .spec as TemplateSpec;
    expect(
      returned.variables.find((v) => v.component === 'BUTTON')?.sample,
    ).toBe('1042');
  });

  it('never sends the Schedura-only fields', () => {
    for (const f of GOLDEN_COMPILE_CASES) {
      const json = JSON.stringify(compileSpec(f.spec, f.handles));
      for (const local of [
        'fillFrom',
        'whenSending',
        'flowName',
        'categoryHintDismissedFor',
        'cdn.daybreak.co',
        'Table booking',
      ])
        expect(json).not.toContain(local);
    }
  });
});

describe('compileSpec — rules', () => {
  it('a TEXT header with one variable sends header_text (positional)', () => {
    const body = compileSpec(
      marketingSpec({
        header: { format: 'TEXT', text: 'Our sale starts {{1}}!' },
        body: { text: 'See you there.' },
        variables: [variable('HEADER', '1', 'Dana')],
      }),
      {},
    );
    expect(componentsOf(body, 'HEADER')).toEqual([
      {
        type: 'HEADER',
        format: 'TEXT',
        text: 'Our sale starts {{1}}!',
        example: { header_text: ['Dana'] },
      },
    ]);
  });

  it('a TEXT header with one variable sends header_text_named_params (named)', () => {
    const body = compileSpec(
      marketingSpec({
        parameterFormat: 'NAMED',
        header: { format: 'TEXT', text: 'Hello {{first_name}}' },
        body: { text: 'See you there.' },
        variables: [variable('HEADER', 'first_name', 'Dana')],
      }),
      {},
    );
    expect(body.parameter_format).toBe('NAMED');
    expect(componentsOf(body, 'HEADER')[0].example).toEqual({
      header_text_named_params: [{ param_name: 'first_name', example: 'Dana' }],
    });
  });

  it('ignores a variables entry no text refers to (no stray example)', () => {
    const body = compileSpec(
      marketingSpec({
        body: { text: 'Fresh beans are in.' },
        variables: [
          variable('BODY', '1', 'Sara'),
          variable('HEADER', '1', 'Dana'),
        ],
      }),
      {},
    );
    expect(body.components).toEqual([
      { type: 'BODY', text: 'Fresh beans are in.' },
    ]);
  });

  it('orders positional samples by key number, not by where the text uses them', () => {
    // Meta maps body_text[0][i] to {{i+1}}: {{1}}'s sample goes first.
    const body = compileSpec(
      marketingSpec({
        body: { text: 'Your {{2}} is ready, {{1}}.' },
        variables: [
          variable('BODY', '2', 'order 1042'),
          variable('BODY', '1', 'Sara'),
        ],
      }),
      {},
    );
    expect(componentsOf(body, 'BODY')[0].example).toEqual({
      body_text: [['Sara', 'order 1042']],
    });
  });

  it('orders by number, not by string: {{10}} comes after {{2}}', () => {
    const keys = Array.from({ length: 10 }, (_, i) => String(i + 1));
    const text = `Hi ${[...keys]
      .reverse()
      .map((k) => `{{${k}}}`)
      .join(' and ')} there.`;
    const body = compileSpec(
      marketingSpec({
        body: { text },
        variables: keys.map((k) => variable('BODY', k, `s${k}`)),
      }),
      {},
    );
    expect(componentsOf(body, 'BODY')[0].example).toEqual({
      body_text: [keys.map((k) => `s${k}`)],
    });
  });

  it('a variable without a sample sends an empty example, never a missing one', () => {
    const body = compileSpec(
      marketingSpec({ body: { text: 'Hi {{1}}, welcome in.' } }),
      {},
    );
    expect(componentsOf(body, 'BODY')[0].example).toEqual({
      body_text: [['']],
    });
  });

  it('sends VOICE_CALL as { type, text } without activeForDays (L5)', () => {
    const body = compileSpec(
      marketingSpec({
        body: { text: 'Questions about your order?' },
        buttons: [{ type: 'VOICE_CALL', text: 'Call us', activeForDays: 3 }],
      }),
      {},
    );
    expect(onlyButton(body)).toEqual({ type: 'VOICE_CALL', text: 'Call us' });
  });

  it('compiles COPY_CODE with whenSending ask exactly like one without it (§6.4)', () => {
    const withAsk: ButtonSpec = {
      type: 'COPY_CODE',
      example: 'BOX10',
      whenSending: 'ask',
    };
    const without: ButtonSpec = { type: 'COPY_CODE', example: 'BOX10' };
    const compile = (b: ButtonSpec) =>
      compileSpec(
        marketingSpec({ body: { text: 'Your code is inside.' }, buttons: [b] }),
        {},
      );
    expect(onlyButton(compile(withAsk))).toEqual({
      type: 'COPY_CODE',
      example: 'BOX10',
    });
    expect(compile(withAsk)).toEqual(compile(without));
  });

  it('emits buttons in the spec order', () => {
    const body = compileSpec(
      marketingSpec({
        body: { text: 'Pick one.' },
        buttons: [
          { type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: '+15550134' },
          { type: 'QUICK_REPLY', text: 'Later' },
          { type: 'QUICK_REPLY', text: 'Stop' },
        ],
      }),
      {},
    );
    const [buttons] = componentsOf(body, 'BUTTONS');
    expect((buttons.buttons as Obj[]).map((b) => b.text)).toEqual([
      'Call us',
      'Later',
      'Stop',
    ]);
  });

  it('MARKETING never sends message_send_ttl_seconds, even with ttlSeconds set', () => {
    const body = compileSpec(
      marketingSpec({ body: { text: 'Hello.' }, ttlSeconds: 600 }),
      {},
    );
    expect(body).not.toHaveProperty('message_send_ttl_seconds');
  });

  it('UTILITY with ttlSeconds null leaves message_send_ttl_seconds out', () => {
    const body = compileSpec(
      { ...emptySpecFor('UTILITY', 'DEFAULT'), body: { text: 'Hello.' } },
      {},
    );
    expect(body).not.toHaveProperty('message_send_ttl_seconds');
  });

  it('footer null → no FOOTER component', () => {
    const body = compileSpec(marketingSpec({ body: { text: 'Hello.' } }), {});
    expect(componentsOf(body, 'FOOTER')).toEqual([]);
  });

  it('OTP with codeExpirationMinutes null → no FOOTER', () => {
    const body = compileSpec(otpSpecWith({ codeExpirationMinutes: null }), {});
    expect(componentsOf(body, 'FOOTER')).toEqual([]);
    expect(body.message_send_ttl_seconds).toBe(600);
  });

  it('an empty OTP button text means Meta’s default: the field is left out', () => {
    const copy = compileSpec(otpSpecWith({ buttonText: '' }), {});
    expect(onlyButton(copy)).toEqual({ type: 'OTP', otp_type: 'COPY_CODE' });

    const oneTap = compileSpec(
      otpSpecWith({
        deliveryType: 'ONE_TAP',
        supportedApps: [
          { packageName: 'co.daybreak.app', signatureHash: 'K8a/AZ3cl2r' },
        ],
        buttonText: '',
      }),
      {},
    );
    expect(onlyButton(oneTap)).toEqual({
      type: 'OTP',
      otp_type: 'ONE_TAP',
      text: 'Copy code',
      supported_apps: [
        { package_name: 'co.daybreak.app', signature_hash: 'K8a/AZ3cl2r' },
      ],
    });
  });

  it('compiles a NAMED carousel as NAMED: no silent renumbering (the rules task blocks it)', () => {
    const spec = emptySpecFor('MARKETING', 'CAROUSEL');
    const body = compileSpec(
      {
        ...spec,
        parameterFormat: 'NAMED',
        body: { text: 'New this week, {{first_name}}.' },
        variables: [variable('BODY', 'first_name', 'Sara')],
      },
      { cards: ['h-c0', 'h-c1'] },
    );
    expect(body.parameter_format).toBe('NAMED');
    expect(componentsOf(body, 'BODY')[0].example).toEqual({
      body_text_named_params: [{ param_name: 'first_name', example: 'Sara' }],
    });
  });

  it('card bodies and card URL buttons carry their own samples', () => {
    const spec = emptySpecFor('MARKETING', 'CAROUSEL');
    const card = (i: number) => ({
      header: {
        format: 'IMAGE' as const,
        sample: null,
        whenSending: 'template_file' as const,
      },
      body: { text: `Card ${i} for {{1}}` },
      buttons: [
        {
          type: 'URL' as const,
          text: 'Order',
          url: 'https://daybreak.co/m/{{1}}',
          urlType: 'DYNAMIC' as const,
        },
      ],
    });
    const body = compileSpec(
      {
        ...spec,
        body: { text: 'Swipe.' },
        carousel: { cards: [card(0), card(1)] },
        variables: [
          variable('CARD_BODY', '1', 'Sara', { cardIndex: 0 }),
          variable('CARD_BUTTON', '1', 'latte', {
            cardIndex: 0,
            buttonIndex: 0,
          }),
          variable('CARD_BODY', '1', 'Omar', { cardIndex: 1 }),
          variable('CARD_BUTTON', '1', 'chai', {
            cardIndex: 1,
            buttonIndex: 0,
          }),
        ],
      },
      { cards: ['h-c0', 'h-c1'] },
    );
    const [carousel] = componentsOf(body, 'CAROUSEL');
    expect((carousel.cards as Obj[])[1]).toEqual({
      components: [
        {
          type: 'HEADER',
          format: 'IMAGE',
          example: { header_handle: ['h-c1'] },
        },
        {
          type: 'BODY',
          text: 'Card 1 for {{1}}',
          example: { body_text: [['Omar']] },
        },
        {
          type: 'BUTTONS',
          buttons: [
            {
              type: 'URL',
              text: 'Order',
              url: 'https://daybreak.co/m/{{1}}',
              example: ['chai'],
            },
          ],
        },
      ],
    });
  });

  it('a media header with no handle yet goes without an example', () => {
    const f = goldenCase('C1c');
    const body = compileSpec(f.spec, {});
    expect(componentsOf(body, 'HEADER')).toEqual([
      { type: 'HEADER', format: 'IMAGE' },
    ]);
  });

  it('does not change the spec it compiles', () => {
    const f = goldenCase('C6');
    const before = JSON.stringify(f.spec);
    compileSpec(f.spec, f.handles);
    expect(JSON.stringify(f.spec)).toBe(before);
  });
});

describe('emptySpecFor', () => {
  const pairs = (
    Object.entries(ALLOWED_TYPES) as [
      TemplateCategory,
      readonly TemplateType[],
    ][]
  ).flatMap(([category, types]) =>
    types.map((type): [TemplateCategory, TemplateType] => [category, type]),
  );

  it.each(pairs)('%s · %s has the §4 empty shape', (category, type) => {
    const spec = emptySpecFor(category, type);
    expect(spec.version).toBe(1);
    expect(spec.category).toBe(category);
    expect(spec.type).toBe(type);
    expect(spec.parameterFormat).toBe('POSITIONAL');
    expect(spec.header).toBeNull();
    expect(spec.body).toEqual({ text: '' });
    expect(spec.footer).toBeNull();
    expect(spec.variables).toEqual([]);
    expect(spec.categoryHintDismissedFor).toBeNull();
    expect(spec.carousel !== null).toBe(type === 'CAROUSEL');
    expect(spec.otp !== null).toBe(type === 'OTP');
    expect(spec.catalog !== null).toBe(type === 'CATALOG');
    expect(spec.callPermission).toBe(type === 'CALL_PERMISSION');
    expect(spec.ttlSeconds).toBe(category === 'AUTHENTICATION' ? 600 : null);
  });

  it('MARKETING · CAROUSEL has 2 empty IMAGE cards', () => {
    expect(emptySpecFor('MARKETING', 'CAROUSEL').carousel).toEqual({
      cards: [0, 1].map(() => ({
        header: { format: 'IMAGE', sample: null, whenSending: 'template_file' },
        body: null,
        buttons: [],
      })),
    });
  });

  it('AUTHENTICATION · OTP defaults to copy code, "Copy code", 600 s', () => {
    const spec = emptySpecFor('AUTHENTICATION', 'OTP');
    expect(spec.otp).toEqual({
      deliveryType: 'COPY_CODE',
      supportedApps: [],
      zeroTapTermsAccepted: false,
      addSecurityRecommendation: true,
      codeExpirationMinutes: 10,
      buttonText: 'Copy code',
    });
    expect(spec.ttlSeconds).toBe(600);
  });

  it('UTILITY · FLOW has one FLOW button with an empty flowId', () => {
    expect(emptySpecFor('UTILITY', 'FLOW').buttons).toEqual([
      { type: 'FLOW', text: '', flowId: '', flowName: '', icon: 'DEFAULT' },
    ]);
  });

  it('MARKETING · CATALOG has the View catalog button', () => {
    const spec = emptySpecFor('MARKETING', 'CATALOG');
    expect(spec.catalog).toEqual({ format: 'CATALOG' });
    expect(spec.buttons).toEqual([{ type: 'CATALOG', text: 'View catalog' }]);
  });

  it('returns fresh objects on every call', () => {
    const a = emptySpecFor('MARKETING', 'CAROUSEL');
    const b = emptySpecFor('MARKETING', 'CAROUSEL');
    expect(a.carousel).not.toBe(b.carousel);
    const cards = a.carousel?.cards ?? [];
    expect(cards).toHaveLength(2);
    expect(cards[0]).not.toBe(cards[1]);
  });
});
