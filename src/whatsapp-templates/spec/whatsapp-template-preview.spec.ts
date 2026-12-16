import type { TemplateSpec, VariableSpec } from '../types/template-spec.types';
import {
  GOLDEN_TEMPLATES,
  type GoldenTemplate,
} from './__fixtures__/golden-templates';
import {
  buildPreview,
  substituteSamples,
  type SavedPlaceRef,
} from './whatsapp-template-preview';

function fixture(id: string): GoldenTemplate {
  const found = GOLDEN_TEMPLATES.find((g) => g.id === id);
  if (!found) throw new Error(`No golden template ${id}`);
  return found;
}

function specOf(id: string): TemplateSpec {
  const spec = fixture(id).spec;
  if (!spec) throw new Error(`Golden template ${id} has no spec`);
  return spec;
}

const C1 = specOf('C1');
const NO_PLACES = new Map<string, SavedPlaceRef>();

function withSample(spec: TemplateSpec, key: string, sample: string) {
  return {
    ...spec,
    variables: spec.variables.map((v) =>
      v.component === 'BODY' && v.key === key ? { ...v, sample } : v,
    ),
  };
}

describe('buildPreview · body and samples', () => {
  it('C1 fills samples into header and body', () => {
    const preview = buildPreview(C1, [], NO_PLACES);
    expect(preview).toMatchObject({
      header: { kind: 'text', text: 'The weekend box is back' },
      footer: 'Reply STOP to opt out',
      callPermission: false,
      cards: null,
    });
    expect(preview.body).toBe(
      'Hi Sara, the weekend pastry box is back. Use code BOX10 for 10% off this week.',
    );
    expect(preview.body).not.toContain('{{');
  });

  it('an unfilled sample stays a {{key}} chip', () => {
    const { body } = buildPreview(withSample(C1, '2', ''), [], NO_PLACES);
    expect(body).toContain('{{2}}');
    expect(body).toContain('Sara');
  });

  it('fills a header variable from a HEADER sample, not a BODY one', () => {
    const spec: TemplateSpec = {
      ...C1,
      header: { format: 'TEXT', text: 'Order {{1}}' },
      variables: [
        {
          component: 'HEADER',
          key: '1',
          sample: '#77',
          fillFrom: { kind: 'ask' },
        },
        {
          component: 'BODY',
          key: '1',
          sample: 'Sara',
          fillFrom: { kind: 'ask' },
        },
      ],
    };
    expect(buildPreview(spec, [], NO_PLACES).header).toEqual({
      kind: 'text',
      text: 'Order #77',
    });
  });

  it('fills a named {{first_name}} variable', () => {
    const vars: VariableSpec[] = [
      {
        component: 'BODY',
        key: 'first_name',
        sample: 'Sara',
        fillFrom: { kind: 'ask' },
      },
    ];
    expect(substituteSamples('Hi {{first_name}}', vars, 'BODY')).toBe(
      'Hi Sara',
    );
  });
});

describe('buildPreview · buttons', () => {
  it('uses Meta’s fixed labels for COPY_CODE, CATALOG and MPM, and the text for the rest', () => {
    const spec: TemplateSpec = {
      ...C1,
      buttons: [
        { type: 'COPY_CODE', example: 'BOX10' },
        { type: 'CATALOG', text: 'View catalog' },
        { type: 'MPM', text: 'View items' },
        { type: 'QUICK_REPLY', text: 'Yes' },
      ],
    };
    expect(buildPreview(spec, [], NO_PLACES).buttons).toEqual([
      { type: 'COPY_CODE', text: 'Copy offer code' },
      { type: 'CATALOG', text: 'View catalog' },
      { type: 'MPM', text: 'View items' },
      { type: 'QUICK_REPLY', text: 'Yes' },
    ]);
  });
});

describe('buildPreview · OTP', () => {
  it('OTP renders Meta’s fixed text, footer and button', () => {
    expect(buildPreview(specOf('C9_COPY_CODE'), [], NO_PLACES)).toEqual({
      header: null,
      body: '123456 is your verification code. For your security, do not share this code.',
      footer: 'This code expires in 10 minutes.',
      buttons: [{ type: 'COPY_CODE', text: 'Copy code' }],
      cards: null,
      callPermission: false,
    });
  });

  it('OTP button text is the autofill text for ONE_TAP and ZERO_TAP', () => {
    expect(buildPreview(specOf('C9_ONE_TAP'), [], NO_PLACES).buttons).toEqual([
      { type: 'COPY_CODE', text: 'Autofill' },
    ]);
  });

  it('drops the security line and the footer when they are off', () => {
    const base = specOf('C9_COPY_CODE');
    const plain: TemplateSpec = {
      ...base,
      otp: {
        ...base.otp!,
        addSecurityRecommendation: false,
        codeExpirationMinutes: null,
      },
    };
    expect(buildPreview(plain, [], NO_PLACES)).toMatchObject({
      body: '123456 is your verification code.',
      footer: null,
    });
  });
});

describe('buildPreview · media and location headers', () => {
  const place = new Map<string, SavedPlaceRef>([
    [
      'p1',
      {
        name: 'Daybreak Coffee · Elm St',
        address: '12 Elm St, Brooklyn, NY 11201',
      },
    ],
  ]);
  const placeSpec: TemplateSpec = {
    ...C1,
    header: {
      format: 'LOCATION',
      whenSending: { kind: 'place', placeId: 'p1' },
    },
  };

  it('a saved-place location header shows its name and address', () => {
    expect(buildPreview(placeSpec, [], place).header).toEqual({
      kind: 'location',
      name: 'Daybreak Coffee · Elm St',
      address: '12 Elm St, Brooklyn, NY 11201',
    });
  });

  it('leaves the place blank when asked at send time, or not found', () => {
    expect(buildPreview(placeSpec, [], NO_PLACES).header).toEqual({
      kind: 'location',
      name: null,
      address: null,
    });
    expect(buildPreview(specOf('C1f'), [], place).header).toEqual({
      kind: 'location',
      name: null,
      address: null,
    });
  });

  it('carries a media sample’s url, and null when there is no sample', () => {
    const upload = {
      source: 'upload',
      r2Key: 'k',
      url: 'https://cdn.example/box.jpg',
      name: 'weekend-box.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1,
    } as const;
    const image: TemplateSpec = {
      ...C1,
      header: { format: 'IMAGE', sample: upload, whenSending: 'template_file' },
    };
    const video: TemplateSpec = {
      ...C1,
      header: { format: 'VIDEO', sample: null, whenSending: 'ask' },
    };
    expect(buildPreview(image, [], NO_PLACES).header).toEqual({
      kind: 'image',
      url: 'https://cdn.example/box.jpg',
    });
    expect(buildPreview(video, [], NO_PLACES).header).toEqual({
      kind: 'video',
      url: null,
    });
  });

  it('a document carries the sample’s name; a synced sample (Meta URL only) has none', () => {
    const upload: TemplateSpec = {
      ...C1,
      header: {
        format: 'DOCUMENT',
        sample: {
          source: 'upload',
          r2Key: 'k',
          url: 'https://cdn.example/r.pdf',
          name: 'receipt-1042.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1,
        },
        whenSending: 'ask',
      },
    };
    expect(buildPreview(upload, [], NO_PLACES).header).toEqual({
      kind: 'document',
      url: 'https://cdn.example/r.pdf',
      name: 'receipt-1042.pdf',
    });

    // C1e is synced from Meta: sample is `{ source: 'meta', url }`, so no name on the wire.
    const synced = buildPreview(specOf('C1e'), [], NO_PLACES).header;
    expect(synced).toMatchObject({ kind: 'document' });
    expect(JSON.parse(JSON.stringify(synced))).not.toHaveProperty('name');
  });
});

describe('buildPreview · carousel and call permission', () => {
  it('carousel cards come out in order with their buttons', () => {
    expect(buildPreview(specOf('C5'), [], NO_PLACES).cards).toEqual([
      {
        header: {
          kind: 'image',
          url: 'https://scontent.whatsapp.net/v/t61.29466-34/maple-latte.jpg?ccb=1-7',
        },
        body: 'Maple oat latte',
        buttons: [{ type: 'URL', text: 'Order' }],
      },
      {
        header: {
          kind: 'image',
          url: 'https://scontent.whatsapp.net/v/t61.29466-34/iced-chai.jpg?ccb=1-7',
        },
        body: 'Iced chai',
        buttons: [{ type: 'URL', text: 'Order' }],
      },
    ]);
  });

  it('each card fills from its own CARD_BODY samples', () => {
    const spec: TemplateSpec = {
      ...specOf('C5'),
      variables: [
        {
          component: 'CARD_BODY',
          key: '1',
          cardIndex: 0,
          sample: '$4',
          fillFrom: { kind: 'ask' },
        },
        {
          component: 'CARD_BODY',
          key: '1',
          cardIndex: 1,
          sample: '$5',
          fillFrom: { kind: 'ask' },
        },
      ],
      carousel: {
        cards: specOf('C5').carousel!.cards.map((card, i) => ({
          ...card,
          body: { text: `Drink ${i} {{1}}` },
        })),
      },
    };
    expect(buildPreview(spec, [], NO_PLACES).cards?.map((c) => c.body)).toEqual(
      ['Drink 0 $4', 'Drink 1 $5'],
    );
  });

  it('substituteSamples scopes a CARD_* variable by cardIndex, and without one matches any', () => {
    const vars: VariableSpec[] = [
      {
        component: 'CARD_BODY',
        key: '1',
        cardIndex: 0,
        sample: 'A',
        fillFrom: { kind: 'ask' },
      },
      {
        component: 'CARD_BODY',
        key: '1',
        cardIndex: 1,
        sample: 'B',
        fillFrom: { kind: 'ask' },
      },
    ];
    expect(
      substituteSamples('{{1}}', vars, 'CARD_BODY', { cardIndex: 1 }),
    ).toBe('B');
    expect(substituteSamples('{{1}}', vars, 'CARD_BODY')).toBe('A');
    expect(substituteSamples('{{1}}', vars, 'BODY')).toBe('{{1}}');
  });

  it('has no cards for any other type, and copies callPermission', () => {
    expect(buildPreview(C1, [], NO_PLACES).cards).toBeNull();
    expect(buildPreview(C1, [], NO_PLACES).callPermission).toBe(false);
    expect(buildPreview(specOf('C8'), [], NO_PLACES).callPermission).toBe(true);
  });
});

describe('buildPreview · OTHER (spec null)', () => {
  const LTO = fixture('LTO');

  it('previews from Meta’s raw components', () => {
    expect(buildPreview(null, LTO.meta.components, NO_PLACES)).toEqual({
      header: {
        kind: 'image',
        url: 'https://scontent.whatsapp.net/v/t61.29466-34/weekend-box.jpg?ccb=1-7',
      },
      body: 'Hi {{1}}, the weekend box is 10% off until Sunday.',
      footer: null,
      buttons: [
        { type: 'COPY_CODE', text: 'Copy offer code' },
        { type: 'URL', text: 'Order now' },
      ],
      cards: null,
      callPermission: false,
    });
  });

  it('reads the footer text, and never throws on junk', () => {
    expect(
      buildPreview(null, fixture('SPM').meta.components, NO_PLACES).footer,
    ).toBe('Daybreak Coffee · Elm St');
    expect(() =>
      buildPreview(
        null,
        [null, 4, 'x', {}, { type: 'BUTTONS', buttons: 'no' }],
        NO_PLACES,
      ),
    ).not.toThrow();
    expect(buildPreview(null, [], NO_PLACES)).toEqual({
      header: null,
      body: '',
      footer: null,
      buttons: [],
      cards: null,
      callPermission: false,
    });
    expect(
      buildPreview(null, undefined as unknown as unknown[], NO_PLACES).body,
    ).toBe('');
  });
});
