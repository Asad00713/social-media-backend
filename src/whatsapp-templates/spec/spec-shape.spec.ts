import { SHAPE_LIST_MAX, SHAPE_TEXT_MAX } from '../whatsapp-template-limits';
import type { TemplateSpec } from '../types/template-spec.types';
import { checkSpecShape } from './spec-shape';

// Marketing · Default, the smallest spec the editor can hold.
const C1_MIN: TemplateSpec = {
  version: 1,
  category: 'MARKETING',
  type: 'DEFAULT',
  parameterFormat: 'POSITIONAL',
  header: null,
  body: { text: 'Hello' },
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

// A spec that uses every union at once.
const C1: TemplateSpec = {
  ...C1_MIN,
  header: {
    format: 'IMAGE',
    sample: {
      source: 'library',
      mediaItemId: 'm1',
      url: 'https://cdn.example/a.png',
      name: 'a.png',
      mimeType: 'image/png',
      sizeBytes: 1200,
      width: 10,
      height: 10,
      folderName: null,
    },
    whenSending: 'template_file',
  },
  body: { text: 'Hi {{1}}, your order {{2}} shipped.' },
  footer: { text: 'Reply STOP to opt out' },
  buttons: [
    { type: 'QUICK_REPLY', text: 'Thanks' },
    {
      type: 'URL',
      text: 'Track',
      url: 'https://x.co/{{1}}',
      urlType: 'DYNAMIC',
    },
    { type: 'PHONE_NUMBER', text: 'Call', phoneNumber: '+15550134' },
    { type: 'COPY_CODE', example: 'BOX10' },
  ],
  variables: [
    {
      component: 'BODY',
      key: '1',
      sample: 'Amy',
      fillFrom: { kind: 'contact.first_name' },
    },
    {
      component: 'BUTTON',
      key: '1',
      buttonIndex: 1,
      sample: 'A1',
      fillFrom: { kind: 'same_as', component: 'BODY', key: '2' },
    },
  ],
};

const issuesOf = (spec: unknown) => {
  const r = checkSpecShape(spec);
  return r.ok ? [] : r.issues;
};

describe('checkSpecShape', () => {
  it('accepts a minimal Marketing · Default spec', () =>
    expect(checkSpecShape(C1_MIN).ok).toBe(true));

  it('accepts a spec that uses every union', () =>
    expect(issuesOf(C1)).toEqual([]));

  it('accepts a half-typed draft over Meta limits', () =>
    expect(checkSpecShape({ ...C1, body: { text: 'x'.repeat(1500) } }).ok).toBe(
      true,
    ));

  it('accepts the other header formats', () => {
    const headers = [
      { format: 'TEXT', text: 'Hi' },
      {
        format: 'VIDEO',
        sample: { source: 'meta', url: 'https://m.example/v' },
        whenSending: 'ask',
      },
      { format: 'DOCUMENT', sample: null, whenSending: 'ask' },
      { format: 'LOCATION', whenSending: { kind: 'ask' } },
      { format: 'LOCATION', whenSending: { kind: 'place', placeId: 'p1' } },
    ];
    for (const header of headers)
      expect(issuesOf({ ...C1_MIN, header })).toEqual([]);
  });

  it('accepts an upload sample', () =>
    expect(
      issuesOf({
        ...C1_MIN,
        header: {
          format: 'IMAGE',
          sample: {
            source: 'upload',
            r2Key: 'k',
            url: 'u',
            name: 'n',
            mimeType: 'image/png',
            sizeBytes: 1,
          },
          whenSending: 'ask',
        },
      }),
    ).toEqual([]));

  it('accepts every other button type', () => {
    const buttons = [
      { type: 'VOICE_CALL', text: 'Call us', activeForDays: null },
      { type: 'VOICE_CALL', text: 'Call us', activeForDays: 7 },
      {
        type: 'FLOW',
        text: 'Open',
        flowId: 'f1',
        flowName: 'Intake',
        icon: 'REVIEW',
      },
      { type: 'CATALOG', text: 'View catalog' },
      { type: 'MPM', text: 'View items' },
      { type: 'SHARE_CONTACT', text: 'Share' },
    ];
    expect(issuesOf({ ...C1_MIN, buttons })).toEqual([]);
  });

  it('accepts a carousel, a catalogue block and an OTP block', () => {
    const card = {
      header: { format: 'IMAGE', sample: null, whenSending: 'ask' },
      body: { text: 'Card' },
      buttons: [{ type: 'QUICK_REPLY', text: 'Go' }],
    };
    expect(
      issuesOf({
        ...C1_MIN,
        type: 'CAROUSEL',
        carousel: { cards: [card, { ...card, body: null }] },
      }),
    ).toEqual([]);
    expect(
      issuesOf({ ...C1_MIN, type: 'CATALOG', catalog: { format: 'MPM' } }),
    ).toEqual([]);
    expect(
      issuesOf({
        ...C1_MIN,
        category: 'AUTHENTICATION',
        type: 'OTP',
        otp: {
          deliveryType: 'ONE_TAP',
          supportedApps: [{ packageName: 'com.a', signatureHash: 'abc' }],
          zeroTapTermsAccepted: false,
          addSecurityRecommendation: true,
          codeExpirationMinutes: null,
          buttonText: 'Autofill',
        },
        ttlSeconds: 600,
      }),
    ).toEqual([]);
  });

  it('refuses a pair outside §4', () =>
    expect(
      issuesOf({ ...C1, category: 'UTILITY', type: 'CAROUSEL' }),
    ).toContainEqual(
      expect.objectContaining({ path: 'type', rule: 'type.pair' }),
    ));

  it('refuses OTP outside Authentication', () =>
    expect(issuesOf({ ...C1, type: 'OTP' })).toContainEqual(
      expect.objectContaining({ path: 'type', rule: 'type.pair' }),
    ));

  it('refuses OTHER', () =>
    expect(issuesOf({ ...C1, type: 'OTHER' })).toContainEqual(
      expect.objectContaining({ path: 'type', rule: 'type.pair' }),
    ));

  it('refuses a type it has never heard of as a plain shape issue', () =>
    expect(issuesOf({ ...C1, type: 'GAME' })).toContainEqual(
      expect.objectContaining({ path: 'type', rule: 'shape' }),
    ));

  it('refuses an unknown category at its path', () =>
    expect(issuesOf({ ...C1, category: 'SPAM' })).toContainEqual(
      expect.objectContaining({ path: 'category', rule: 'shape' }),
    ));

  it('refuses version other than 1', () =>
    expect(issuesOf({ ...C1, version: 2 })).toContainEqual(
      expect.objectContaining({ path: 'version' }),
    ));

  it('refuses an unknown button type with its path', () =>
    expect(
      issuesOf({ ...C1, buttons: [{ type: 'GAME', text: 'x' }] }),
    ).toContainEqual(expect.objectContaining({ path: 'buttons.0.type' })));

  it('reports a missing key on a button at its path', () =>
    expect(
      issuesOf({
        ...C1,
        buttons: [
          { type: 'QUICK_REPLY', text: 'a' },
          { type: 'URL', text: 'x', urlType: 'STATIC' },
        ],
      }),
    ).toContainEqual(expect.objectContaining({ path: 'buttons.1.url' })));

  it('refuses a missing required block', () => {
    const noBody: Record<string, unknown> = { ...C1 };
    delete noBody.body;
    expect(issuesOf(noBody)).toContainEqual(
      expect.objectContaining({ path: 'body' }),
    );
  });

  it('refuses a bad header with the path of the field', () => {
    expect(
      issuesOf({
        ...C1,
        header: { format: 'IMAGE', sample: null, whenSending: 'later' },
      }),
    ).toContainEqual(expect.objectContaining({ path: 'header.whenSending' }));
    expect(issuesOf({ ...C1, header: { format: 'GIF' } })).toContainEqual(
      expect.objectContaining({ path: 'header.format' }),
    );
  });

  it('refuses a bad card button at its full path', () =>
    expect(
      issuesOf({
        ...C1_MIN,
        type: 'CAROUSEL',
        carousel: {
          cards: [
            {
              header: { format: 'IMAGE', sample: null, whenSending: 'ask' },
              body: null,
              buttons: [{ type: 'QUICK_REPLY', text: 'a' }, { type: 'NOPE' }],
            },
          ],
        },
      }),
    ).toContainEqual(
      expect.objectContaining({ path: 'carousel.cards.0.buttons.1.type' }),
    ));

  it('refuses a bad variable', () =>
    expect(
      issuesOf({
        ...C1,
        variables: [
          {
            component: 'BODY',
            key: '1',
            sample: 'x',
            fillFrom: { kind: 'telepathy' },
          },
        ],
      }),
    ).toContainEqual(
      expect.objectContaining({ path: 'variables.0.fillFrom.kind' }),
    ));

  it('refuses text over the shape cap', () => {
    expect(
      issuesOf({ ...C1, body: { text: 'x'.repeat(SHAPE_TEXT_MAX + 1) } }),
    ).toContainEqual(expect.objectContaining({ path: 'body.text' }));
    expect(
      checkSpecShape({ ...C1, body: { text: 'x'.repeat(SHAPE_TEXT_MAX) } }).ok,
    ).toBe(true);
  });

  it('refuses a list over the shape cap', () =>
    expect(
      issuesOf({
        ...C1,
        buttons: Array.from({ length: SHAPE_LIST_MAX + 1 }, () => ({
          type: 'QUICK_REPLY',
          text: 'a',
        })),
      }),
    ).toContainEqual(expect.objectContaining({ path: 'buttons' })));

  it('COPY_CODE whenSending: absent, template_code and ask pass; anything else fails at its path', () => {
    for (const whenSending of [undefined, 'template_code', 'ask'])
      expect(
        issuesOf({
          ...C1,
          buttons: [{ type: 'COPY_CODE', example: 'BOX10', whenSending }],
        }),
      ).toEqual([]);
    expect(
      issuesOf({
        ...C1,
        buttons: [
          { type: 'COPY_CODE', example: 'BOX10', whenSending: 'later' },
        ],
      }),
    ).toContainEqual(
      expect.objectContaining({ path: 'buttons.0.whenSending', rule: 'shape' }),
    );
  });

  it('returns a copy with unknown keys dropped at every depth', () => {
    const header = C1.header as Extract<
      TemplateSpec['header'],
      { format: 'IMAGE' | 'VIDEO' | 'DOCUMENT' }
    >;
    const dirty = {
      ...C1,
      junk: { deep: 'x'.repeat(10_000) },
      header: {
        ...header,
        extra: 1,
        sample: { ...header.sample, evil: true },
      },
      body: { ...C1.body, html: '<b>' },
      footer: { ...C1.footer, x: 1 },
      buttons: C1.buttons.map((b) => ({ ...b, onClick: 'x' })),
      variables: C1.variables.map((v) => ({
        ...v,
        y: 2,
        fillFrom: { ...v.fillFrom, z: 3 },
      })),
    };
    const r = checkSpecShape(dirty);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec).toStrictEqual(C1);
    expect(r.spec).not.toBe(dirty);
  });

  it('keeps the carousel, OTP and location shapes whole and drops their extras', () => {
    const carousel: TemplateSpec = {
      ...C1_MIN,
      type: 'CAROUSEL',
      carousel: {
        cards: [
          {
            header: {
              format: 'VIDEO',
              sample: {
                source: 'upload',
                r2Key: 'k',
                url: 'https://cdn.example/v.mp4',
                name: 'v.mp4',
                mimeType: 'video/mp4',
                sizeBytes: 9,
                durationSec: 3,
              },
              whenSending: 'ask',
            },
            body: null,
            buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }],
          },
        ],
      },
    };
    const withExtras = {
      ...carousel,
      carousel: {
        extra: 1,
        cards: carousel.carousel!.cards.map((c) => ({ ...c, extra: 1 })),
      },
    };
    const c = checkSpecShape(withExtras);
    expect(c.ok && c.spec).toStrictEqual(carousel);

    const otp: TemplateSpec = {
      ...C1_MIN,
      category: 'AUTHENTICATION',
      type: 'OTP',
      otp: {
        deliveryType: 'ONE_TAP',
        supportedApps: [{ packageName: 'com.x', signatureHash: 'abcdefghijk' }],
        zeroTapTermsAccepted: false,
        addSecurityRecommendation: true,
        codeExpirationMinutes: null,
        buttonText: 'Autofill',
      },
      ttlSeconds: 600,
    };
    const o = checkSpecShape({
      ...otp,
      otp: {
        ...otp.otp,
        extra: 1,
        supportedApps: [{ ...otp.otp!.supportedApps[0], extra: 1 }],
      },
    });
    expect(o.ok && o.spec).toStrictEqual(otp);

    const location: TemplateSpec = {
      ...C1_MIN,
      header: {
        format: 'LOCATION',
        whenSending: { kind: 'place', placeId: 'p1' },
      },
    };
    const l = checkSpecShape({
      ...location,
      header: {
        format: 'LOCATION',
        whenSending: { kind: 'place', placeId: 'p1', lat: 1 },
      },
    });
    expect(l.ok && l.spec).toStrictEqual(location);
  });

  it('refuses a non-object', () => {
    for (const bad of ['x', null, undefined, 3, [], [C1]])
      expect(checkSpecShape(bad).ok).toBe(false);
  });

  it('reports every issue, not just the first', () =>
    expect(
      issuesOf({
        ...C1,
        version: 3,
        parameterFormat: 'X',
        callPermission: 'yes',
      }).map((i) => i.path),
    ).toEqual(['version', 'parameterFormat', 'callPermission']));
});
