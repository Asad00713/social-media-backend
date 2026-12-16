import type { Readiness } from '../types/readiness';
import type {
  ButtonSpec,
  TemplateSpec,
  VariableSpec,
} from '../types/template-spec.types';
import {
  cardWith,
  carouselWith,
  otpSpecWith,
  READINESS_MISSING,
  READINESS_OK,
  READINESS_UNKNOWN,
  specWith,
} from './__fixtures__/rules.fixtures';
import {
  validateTemplateSpec,
  type RuleId,
  type RuleIssue,
} from './whatsapp-template-rules';
import {
  densityShortfall,
  listJoin,
} from './whatsapp-template-rules-checklist';
import { isWhatsAppNumber } from './whatsapp-template-rules-fields';
import {
  BODY_MAX,
  CARDS,
  COPY_CODE_MAX,
  FOOTER_MAX,
  HEADER_TEXT_MAX,
} from '../whatsapp-template-limits';

function validate(
  spec: TemplateSpec,
  readiness: Readiness | null = READINESS_OK,
): RuleIssue[] {
  return validateTemplateSpec(spec, { readiness });
}

const rulesOf = (spec: TemplateSpec, readiness?: Readiness | null) =>
  validate(spec, readiness).map((i) => i.rule);

function issueOf(
  spec: TemplateSpec,
  rule: RuleId,
  readiness?: Readiness | null,
): RuleIssue | undefined {
  return validate(spec, readiness).find((i) => i.rule === rule);
}

function variable(
  component: VariableSpec['component'],
  key: string,
  sample: string,
  extra: Partial<VariableSpec> = {},
): VariableSpec {
  return { component, key, sample, fillFrom: { kind: 'ask' }, ...extra };
}

const qr = (text: string): ButtonSpec => ({ type: 'QUICK_REPLY', text });
const url = (
  link: string,
  urlType: 'STATIC' | 'DYNAMIC' = 'STATIC',
  text = 'Order',
): ButtonSpec => ({ type: 'URL', text, url: link, urlType });

describe('validateTemplateSpec', () => {
  it('passes a clean template', () => {
    expect(validate(specWith())).toEqual([]);
  });

  describe('issue paths', () => {
    it('C1b: the first empty sample, then the body twice, in §6.1 row order', () => {
      const spec = specWith({
        body: { text: '{{1}} box is back {{2}}' },
        variables: [variable('BODY', '1', ''), variable('BODY', '2', '')],
      });
      expect(validate(spec)).toEqual([
        {
          path: 'variables.0.sample',
          rule: 'samples.all',
          message: '{{1}} and {{2}} have none.',
        },
        {
          path: 'body.text',
          rule: 'body.edges',
          message: 'Add words before {{1}} and after {{2}}.',
        },
        {
          path: 'body.text',
          rule: 'body.density',
          message: 'About 3 more words for 2 variables.',
        },
      ]);
    });

    it('a 26-character second button points at buttons.1.text', () => {
      const spec = specWith({
        buttons: [qr('Yes please'), qr('x'.repeat(26))],
      });
      expect(validate(spec)).toEqual([
        {
          path: 'buttons.1.text',
          rule: 'button.text.length',
          message: 'Button text can be 25 characters at most.',
        },
      ]);
    });

    it('a variable with no variables entry points at the text that holds it', () => {
      const spec = specWith({
        body: { text: 'Hi {{1}}, your order is ready for pickup today.' },
        variables: [],
      });
      expect(issueOf(spec, 'samples.all')).toEqual({
        path: 'body.text',
        rule: 'samples.all',
        message: '{{1}} has none.',
      });
    });

    it('a card body failing the edges rule points at that card', () => {
      const cards = [cardWith(), cardWith(), cardWith()];
      cards[1] = { ...cards[1], body: { text: '{{1}} is on the menu today' } };
      const spec = {
        ...carouselWith(cards),
        variables: [
          variable('CARD_BODY', '1', 'Maple oat latte', { cardIndex: 1 }),
        ],
      };
      expect(issueOf(spec, 'body.edges')).toEqual({
        path: 'carousel.cards.1.body.text',
        rule: 'body.edges',
        message: 'Add words before {{1}}.',
      });
    });

    it('never prefixes a path with spec. and never leaves one empty', () => {
      const spec = specWith({
        header: { format: 'TEXT', text: '' },
        body: { text: '{{1}}' },
        footer: { text: 'Hi {{1}}' },
        buttons: [qr(''), url('http://x.co'), qr('Later')],
        ttlSeconds: 20,
      });
      const issues = validate(spec);
      expect(issues.length).toBeGreaterThan(4);
      for (const issue of issues) {
        expect(issue.path).not.toBe('');
        expect(issue.path.startsWith('spec.')).toBe(false);
      }
    });
  });

  describe('variables', () => {
    const named = (patch: Partial<TemplateSpec>) =>
      specWith({ parameterFormat: 'NAMED', ...patch });

    it('NAMED var_a and var_b pass vars.named', () => {
      const spec = named({
        body: { text: 'Hi {{var_a}}, your {{var_b}} order is ready now.' },
        variables: [
          variable('BODY', 'var_a', 'Sara'),
          variable('BODY', 'var_b', 'latte'),
        ],
      });
      expect(rulesOf(spec)).not.toContain('vars.named');
    });

    it('NAMED var_1 fails vars.named (lowercase letters and _ only)', () => {
      const spec = named({
        body: { text: 'Hi {{var_1}}, your order is ready for pickup now.' },
        variables: [variable('BODY', 'var_1', 'Sara')],
      });
      expect(issueOf(spec, 'vars.named')?.path).toBe('body.text');
    });

    it('NAMED: a name used in the header and again in the body fails vars.named', () => {
      const spec = named({
        header: { format: 'TEXT', text: 'Hello {{first_name}}' },
        body: { text: 'Thanks {{first_name}}, your order is ready now.' },
        variables: [
          variable('HEADER', 'first_name', 'Sara'),
          variable('BODY', 'first_name', 'Sara'),
        ],
      });
      expect(issueOf(spec, 'vars.named')?.path).toBe('body.text');
    });

    it('punctuation alone after the last variable still fails body.edges', () => {
      const spec = specWith({
        body: { text: 'Hi {{1}}, your order from the shop is {{2}}.' },
        variables: [
          variable('BODY', '1', 'Sara'),
          variable('BODY', '2', 'ready'),
        ],
      });
      expect(issueOf(spec, 'body.edges')?.message).toBe(
        'Add words after {{2}}.',
      );
    });

    it('density counts distinct keys and skips punctuation-only tokens', () => {
      expect(densityShortfall('Hi {{1}} and {{1}} again today')).toBeNull();
      expect(densityShortfall('Hi , {{1}} ok')).toEqual({ n: 1, k: 1 });
      expect(densityShortfall('No variables here')).toBeNull();
    });

    it('density uses singular copy for one word and one variable', () => {
      const spec = specWith({
        body: { text: 'Hi {{1}} there' },
        variables: [variable('BODY', '1', 'Sara')],
      });
      expect(issueOf(spec, 'body.density')?.message).toBe(
        'About 1 more word for 1 variable.',
      );
    });

    it('lists join with commas and a final “and”', () => {
      expect(listJoin(['{{1}}'])).toBe('{{1}}');
      expect(listJoin(['{{1}}', '{{2}}', '{{3}}'])).toBe(
        '{{1}}, {{2}} and {{3}}',
      );
    });
  });

  describe('field rules (§6.2)', () => {
    it('a 26-character button → button.text.length', () => {
      expect(rulesOf(specWith({ buttons: [qr('x'.repeat(26))] }))).toEqual([
        'button.text.length',
      ]);
    });

    it('a footer variable → footer.vars', () => {
      expect(
        issueOf(specWith({ footer: { text: 'Hi {{1}}' } }), 'footer.vars'),
      ).toEqual({
        path: 'footer.text',
        rule: 'footer.vars',
        message: 'Footers can’t have variables.',
      });
    });

    it('a DYNAMIC url whose {{1}} is not at the end → button.url', () => {
      const spec = specWith({
        buttons: [url('https://x.co/{{1}}/a', 'DYNAMIC')],
      });
      expect(issueOf(spec, 'button.url')).toEqual({
        path: 'buttons.0.url',
        rule: 'button.url',
        message: 'A dynamic link ends with {{1}}.',
      });
    });

    it('an http:// url → button.url', () => {
      expect(
        issueOf(
          specWith({ buttons: [url('http://daybreak.co')] }),
          'button.url',
        )?.message,
      ).toBe('Enter a full https:// link.');
    });

    it('phone 555 → button.phone', () => {
      const spec = specWith({
        buttons: [
          { type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: '555' },
        ],
      });
      expect(issueOf(spec, 'button.phone')?.path).toBe('buttons.0.phoneNumber');
    });

    it('a WhatsApp number needs + and its country code', () => {
      expect(isWhatsAppNumber('+12133734253')).toBe(true);
      expect(isWhatsAppNumber(' +12133734253 ')).toBe(true);
      expect(isWhatsAppNumber('12133734253')).toBe(false);
      expect(isWhatsAppNumber('555')).toBe(false);
      expect(isWhatsAppNumber('')).toBe(false);
      expect(isWhatsAppNumber(`+${'1'.repeat(20)}`)).toBe(false);
    });

    it('3 URL buttons → button.count', () => {
      const spec = specWith({
        buttons: [
          url('https://daybreak.co/a', 'STATIC', 'A'),
          url('https://daybreak.co/b', 'STATIC', 'B'),
          url('https://daybreak.co/c', 'STATIC', 'C'),
        ],
      });
      expect(issueOf(spec, 'button.count')).toEqual({
        path: 'buttons',
        rule: 'button.count',
        message:
          'Up to 10 buttons: 2 websites and 1 each of phone, offer code, call and flow.',
      });
    });

    it('quick reply, URL, quick reply → buttons.grouped', () => {
      const spec = specWith({
        buttons: [qr('Yes'), url('https://daybreak.co'), qr('No')],
      });
      expect(issueOf(spec, 'buttons.grouped')?.path).toBe('buttons');
    });

    it('two buttons with the same trimmed label → button.text.duplicate on the second', () => {
      const spec = specWith({ buttons: [qr('Yes'), qr(' Yes ')] });
      expect(issueOf(spec, 'button.text.duplicate')?.path).toBe(
        'buttons.1.text',
      );
      expect(rulesOf(specWith({ buttons: [qr('Yes'), qr('yes')] }))).toEqual(
        [],
      );
    });

    it('a catalogue template with another button → button.count with Meta’s fixed copy', () => {
      const spec = specWith({
        type: 'CATALOG',
        catalog: { format: 'CATALOG' },
        buttons: [qr('More')],
      });
      expect(issueOf(spec, 'button.count')?.message).toBe(
        'One button, text set by Meta.',
      );
    });

    it('an MPM template without a header → mpm.header', () => {
      const spec = specWith({
        type: 'CATALOG',
        catalog: { format: 'MPM' },
        buttons: [{ type: 'MPM', text: 'View items' }],
      });
      expect(issueOf(spec, 'mpm.header')?.path).toBe('header');
    });

    it('a CATALOG template with a header → header.catalog.none; MPM with one does not', () => {
      const header = { format: 'TEXT' as const, text: 'Fresh beans' };
      const catalog = specWith({
        type: 'CATALOG',
        catalog: { format: 'CATALOG' },
        header,
        buttons: [{ type: 'CATALOG', text: 'View catalog' }],
      });
      const mpm = specWith({
        type: 'CATALOG',
        catalog: { format: 'MPM' },
        header,
        buttons: [{ type: 'MPM', text: 'View items' }],
      });
      expect(issueOf(catalog, 'header.catalog.none')?.path).toBe('header');
      expect(rulesOf(mpm)).toEqual([]);
    });

    it('UTILITY · CAROUSEL → type.pair', () => {
      const spec = {
        ...carouselWith([cardWith(), cardWith()]),
        category: 'UTILITY' as const,
      };
      expect(issueOf(spec, 'type.pair')?.path).toBe('type');
    });

    it('a 10-character signature hash → otp.hash', () => {
      const spec = otpSpecWith({
        deliveryType: 'ONE_TAP',
        supportedApps: [
          { packageName: 'com.daybreak.app', signatureHash: 'K8a/AZ3cl2' },
        ],
      });
      expect(issueOf(spec, 'otp.hash')?.path).toBe(
        'otp.supportedApps.0.signatureHash',
      );
    });

    it('package app → otp.package', () => {
      const spec = otpSpecWith({
        deliveryType: 'ONE_TAP',
        supportedApps: [{ packageName: 'app', signatureHash: 'K8a/AZ3cl2d' }],
      });
      expect(issueOf(spec, 'otp.package')?.path).toBe(
        'otp.supportedApps.0.packageName',
      );
    });

    it('6 apps → otp.apps.max', () => {
      const app = {
        packageName: 'com.daybreak.app',
        signatureHash: 'K8a/AZ3cl2d',
      };
      const spec = otpSpecWith({
        deliveryType: 'ONE_TAP',
        supportedApps: Array.from({ length: 6 }, () => app),
      });
      expect(issueOf(spec, 'otp.apps.max')?.path).toBe('otp.supportedApps');
    });

    it('AUTHENTICATION with a 20-second validity → ttl.range', () => {
      expect(
        issueOf({ ...otpSpecWith(), ttlSeconds: 20 }, 'ttl.range')?.path,
      ).toBe('ttlSeconds');
    });

    it('a MARKETING validity → ttl.range', () => {
      expect(rulesOf(specWith({ ttlSeconds: 600 }))).toEqual(['ttl.range']);
    });

    it('header text with * → header.text.format', () => {
      const spec = specWith({ header: { format: 'TEXT', text: 'Big *sale*' } });
      expect(issueOf(spec, 'header.text.format')?.path).toBe('header.text');
    });

    it('SHARE_CONTACT with a LOCATION header → button.share_contact.location', () => {
      const spec = specWith({
        header: { format: 'LOCATION', whenSending: { kind: 'ask' } },
        buttons: [{ type: 'SHARE_CONTACT', text: 'Share contact' }],
      });
      expect(issueOf(spec, 'button.share_contact.location')?.path).toBe(
        'buttons.0',
      );
    });
  });

  // One passing and one failing case for each §6.2 rule that the golden table
  // does not cover. The limits are the ones in whatsapp-template-limits.ts,
  // so a change to a limit moves the boundary here too.
  describe('field rules without a golden case (§6.2): a pass and a fail each', () => {
    const header = (text: string) =>
      specWith({ header: { format: 'TEXT', text } });
    const withButton = (b: ButtonSpec) => specWith({ buttons: [b] });
    const cardTexted = (text: string) => {
      const cards = [cardWith(), cardWith()];
      cards[1] = { ...cards[1], body: { text } };
      return carouselWith(cards);
    };
    const cardButtons = (n: number) =>
      carouselWith([
        cardWith(),
        cardWith(Array.from({ length: n }, (_, i) => qr(`Option ${i + 1}`))),
      ]);

    it('header.text.length: exactly 60 passes, 61 fails on header.text', () => {
      expect(rulesOf(header('x'.repeat(HEADER_TEXT_MAX)))).not.toContain(
        'header.text.length',
      );
      expect(
        issueOf(header('x'.repeat(HEADER_TEXT_MAX + 1)), 'header.text.length'),
      ).toEqual({
        path: 'header.text',
        rule: 'header.text.length',
        message: 'The header can be 60 characters at most.',
      });
    });

    it('header.text.vars: one variable passes, two fail on header.text', () => {
      const one = {
        ...header('Hi {{1}}'),
        variables: [variable('HEADER', '1', 'Sara')],
      };
      expect(rulesOf(one)).not.toContain('header.text.vars');
      expect(issueOf(header('Hi {{1}} and {{2}}'), 'header.text.vars')).toEqual(
        {
          path: 'header.text',
          rule: 'header.text.vars',
          message: 'A header can have one variable at most.',
        },
      );
    });

    it('body.required: some text passes, whitespace only fails on body.text', () => {
      expect(rulesOf(specWith())).not.toContain('body.required');
      expect(
        issueOf(specWith({ body: { text: '   ' } }), 'body.required'),
      ).toEqual({
        path: 'body.text',
        rule: 'body.required',
        message: 'Write the message text.',
      });
    });

    it('body.length: exactly 1,024 passes, 1,025 fails on body.text', () => {
      expect(
        rulesOf(specWith({ body: { text: 'x'.repeat(BODY_MAX) } })),
      ).not.toContain('body.length');
      expect(
        issueOf(
          specWith({ body: { text: 'x'.repeat(BODY_MAX + 1) } }),
          'body.length',
        ),
      ).toEqual({
        path: 'body.text',
        rule: 'body.length',
        message: 'The body can be 1,024 characters at most.',
      });
    });

    it('body.var.chars: {{1}} passes, {{a#b}} fails on body.text (# $ and % are refused)', () => {
      expect(
        rulesOf(
          specWith({
            body: { text: 'Hi {{1}}, your order is ready for pickup now.' },
            variables: [variable('BODY', '1', 'Sara')],
          }),
        ),
      ).not.toContain('body.var.chars');
      for (const key of ['a#b', 'a$b', 'a%b']) {
        expect(
          issueOf(
            specWith({
              body: { text: `Hi {{${key}}}, your order is ready for pickup.` },
            }),
            'body.var.chars',
          ),
        ).toEqual({
          path: 'body.text',
          rule: 'body.var.chars',
          message: 'Variables can’t contain #, $ or %.',
        });
      }
    });

    it('vars.sequence: {{1}} {{2}} passes, {{1}} {{3}} and {{2}} {{1}} fail on body.text', () => {
      const body = (text: string) =>
        specWith({
          body: { text },
          variables: [
            variable('BODY', '1', 'Sara'),
            variable('BODY', '2', 'latte'),
          ],
        });
      expect(
        rulesOf(body('Hi {{1}}, your {{2}} order is ready for pickup now.')),
      ).not.toContain('vars.sequence');
      for (const text of [
        'Hi {{1}}, your {{3}} order is ready for pickup now.',
        'Hi {{2}}, your {{1}} order is ready for pickup now.',
      ]) {
        expect(issueOf(body(text), 'vars.sequence')).toEqual({
          path: 'body.text',
          rule: 'vars.sequence',
          message: 'Number the variables 1, 2, 3 in order.',
        });
      }
    });

    it('footer.length: exactly 60 passes, 61 fails on footer.text', () => {
      expect(
        rulesOf(specWith({ footer: { text: 'x'.repeat(FOOTER_MAX) } })),
      ).not.toContain('footer.length');
      expect(
        issueOf(
          specWith({ footer: { text: 'x'.repeat(FOOTER_MAX + 1) } }),
          'footer.length',
        ),
      ).toEqual({
        path: 'footer.text',
        rule: 'footer.length',
        message: 'The footer can be 60 characters at most.',
      });
    });

    it('button.copycode: letters and digits up to 20 pass; a symbol, a space, empty or 21 characters fail on buttons.0.example', () => {
      for (const example of ['SAVE20', 'a'.repeat(COPY_CODE_MAX)]) {
        expect(
          rulesOf(withButton({ type: 'COPY_CODE', example })),
        ).not.toContain('button.copycode');
      }
      for (const example of [
        'SAVE-20',
        'SAVE 20',
        '',
        'a'.repeat(COPY_CODE_MAX + 1),
      ]) {
        expect(
          issueOf(
            withButton({ type: 'COPY_CODE', example }),
            'button.copycode',
          ),
        ).toEqual({
          path: 'buttons.0.example',
          rule: 'button.copycode',
          message: 'Use 1 to 20 letters and numbers.',
        });
      }
    });

    it('button.flow: a chosen Flow passes, a blank one fails on buttons.0.flowId', () => {
      const flow = (flowId: string): ButtonSpec => ({
        type: 'FLOW',
        text: 'Book a table',
        flowId,
        flowName: 'Table booking',
        icon: 'DEFAULT',
      });
      expect(rulesOf(withButton(flow('flow-booking')))).not.toContain(
        'button.flow',
      );
      expect(issueOf(withButton(flow('  ')), 'button.flow')).toEqual({
        path: 'buttons.0.flowId',
        rule: 'button.flow',
        message: 'Choose a published Flow.',
      });
    });

    it('card.body.length: exactly 160 passes, 161 fails on that card’s body', () => {
      expect(rulesOf(cardTexted('x'.repeat(CARDS.bodyMax)))).not.toContain(
        'card.body.length',
      );
      expect(
        issueOf(cardTexted('x'.repeat(CARDS.bodyMax + 1)), 'card.body.length'),
      ).toEqual({
        path: 'carousel.cards.1.body.text',
        rule: 'card.body.length',
        message: 'Card text can be 160 characters at most.',
      });
    });

    it('card.buttons: two quick replies pass; three, or a phone number twice, fail on that card’s buttons', () => {
      expect(rulesOf(cardButtons(CARDS.buttonsMax))).not.toContain(
        'card.buttons',
      );
      expect(
        issueOf(cardButtons(CARDS.buttonsMax + 1), 'card.buttons'),
      ).toEqual({
        path: 'carousel.cards.1.buttons',
        rule: 'card.buttons',
        message: 'Up to 2 buttons per card: website, phone or quick reply.',
      });
      const phone = (text: string): ButtonSpec => ({
        type: 'PHONE_NUMBER',
        text,
        phoneNumber: '+12133734253',
      });
      expect(
        issueOf(
          carouselWith([cardWith(), cardWith([phone('Call'), phone('Ring')])]),
          'card.buttons',
        )?.path,
      ).toBe('carousel.cards.1.buttons');
    });
  });

  describe('checklist rules (§6.1)', () => {
    it('ONE_TAP without apps → otp.apps', () => {
      expect(
        issueOf(otpSpecWith({ deliveryType: 'ONE_TAP' }), 'otp.apps'),
      ).toEqual({
        path: 'otp.supportedApps',
        rule: 'otp.apps',
        message: 'Android app added for one-tap',
      });
    });

    it('ZERO_TAP with terms not accepted → otp.terms', () => {
      const spec = otpSpecWith({
        deliveryType: 'ZERO_TAP',
        supportedApps: [
          { packageName: 'com.daybreak.app', signatureHash: 'K8a/AZ3cl2d' },
        ],
        zeroTapTermsAccepted: false,
      });
      expect(rulesOf(spec)).toEqual(['otp.terms']);
      expect(issueOf(spec, 'otp.terms')?.path).toBe('otp.zeroTapTermsAccepted');
    });

    it('an OTP expiry out of range → otp.expiry', () => {
      expect(
        issueOf(otpSpecWith({ codeExpirationMinutes: 91 }), 'otp.expiry')?.path,
      ).toBe('otp.codeExpirationMinutes');
    });

    it('1 card → cards.min (and the field rule cards.count, as on the frontend)', () => {
      const rules = rulesOf(carouselWith([cardWith()]));
      expect(rules).toContain('cards.min');
      expect(rules).toContain('cards.count');
      expect(issueOf(carouselWith([cardWith()]), 'cards.min')?.path).toBe(
        'carousel.cards',
      );
    });

    it('11 cards → cards.count, not cards.min', () => {
      const rules = rulesOf(
        carouselWith(Array.from({ length: 11 }, () => cardWith())),
      );
      expect(rules).toEqual(['cards.count']);
    });

    it('card 2 with a different button type → cards.same', () => {
      const spec = carouselWith([cardWith(), cardWith([qr('More')])]);
      expect(issueOf(spec, 'cards.same')).toEqual({
        path: 'carousel.cards',
        rule: 'cards.same',
        message: 'Card 2 differs from card 1.',
      });
    });

    it('a card without media → cards.media at that card', () => {
      const second = cardWith();
      second.header = { ...second.header, sample: null };
      expect(
        issueOf(carouselWith([cardWith(), second]), 'cards.media'),
      ).toEqual({
        path: 'carousel.cards.1.header.sample',
        rule: 'cards.media',
        message: 'Card 2 has none yet.',
      });
    });

    it('an IMAGE header with no sample → header.sample', () => {
      const spec = specWith({
        header: { format: 'IMAGE', sample: null, whenSending: 'template_file' },
      });
      expect(validate(spec)).toEqual([
        {
          path: 'header.sample',
          rule: 'header.sample',
          message: 'Header has a sample image',
        },
      ]);
    });

    it('a header file of the wrong type is refused', () => {
      const spec = specWith({
        header: {
          format: 'IMAGE',
          sample: {
            source: 'upload',
            r2Key: 'wa-samples/a.gif',
            url: 'https://cdn.example.test/a.gif',
            name: 'a.gif',
            mimeType: 'image/gif',
            sizeBytes: 1000,
          },
          whenSending: 'template_file',
        },
      });
      expect(issueOf(spec, 'header.sample')?.message).toBe(
        'The file was refused. Pick a JPG or PNG under 5 MB.',
      );
    });

    it('never returns the warnings (opt-out, reads as utility)', () => {
      const marketing = specWith({ body: { text: 'Fresh beans are in.' } });
      const utility = specWith({
        category: 'UTILITY',
        body: { text: 'Your order shipped. Use code SAVE20 next time.' },
      });
      expect(validate(marketing)).toEqual([]);
      expect(validate(utility)).toEqual([]);
    });

    it('in fix mode body.edges points at Meta’s reason', () => {
      const spec = specWith({
        body: { text: 'Hi there, your order is {{1}}' },
        variables: [variable('BODY', '1', 'ready')],
      });
      expect(
        validateTemplateSpec(spec, {
          readiness: READINESS_OK,
          mode: 'fix',
        }).find((i) => i.rule === 'body.edges')?.message,
      ).toBe('Meta’s reason for the rejection.');
    });
  });

  describe('readiness', () => {
    const catalog = specWith({
      type: 'CATALOG',
      catalog: { format: 'CATALOG' },
      buttons: [{ type: 'CATALOG', text: 'View catalog' }],
    });
    const flow = (flowId: string) =>
      specWith({
        type: 'FLOW',
        buttons: [
          {
            type: 'FLOW',
            text: 'Book a table',
            flowId,
            flowName: 'Table booking',
            icon: 'DEFAULT',
          },
        ],
      });
    const calling = specWith({ type: 'CALL_PERMISSION', callPermission: true });

    it('CATALOG with no catalogue → ready.catalog', () => {
      expect(issueOf(catalog, 'ready.catalog', READINESS_MISSING)).toEqual({
        path: 'catalog',
        rule: 'ready.catalog',
        message: 'Connect one in Commerce Manager.',
      });
    });

    it('CATALOG when the catalogue state is unknown, or readiness is null → no issue', () => {
      expect(rulesOf(catalog, READINESS_UNKNOWN)).toEqual([]);
      expect(rulesOf(catalog, null)).toEqual([]);
    });

    it('a Flow that is not published → ready.flow', () => {
      expect(issueOf(flow('flow-gone'), 'ready.flow')?.path).toBe(
        'buttons.0.flowId',
      );
      expect(rulesOf(flow('flow-booking'))).toEqual([]);
      expect(rulesOf(flow('flow-gone'), READINESS_UNKNOWN)).toEqual([]);
    });

    it('no published Flows → ready.flow with the account copy', () => {
      expect(
        issueOf(flow('flow-booking'), 'ready.flow', READINESS_MISSING)?.message,
      ).toBe('No published Flows in this account yet.');
    });

    it('Calling off on every number → ready.calling', () => {
      expect(issueOf(calling, 'ready.calling', READINESS_MISSING)).toEqual({
        path: 'callPermission',
        rule: 'ready.calling',
        message: 'Turn on Calling for +1 555 0134 in WhatsApp Manager.',
      });
    });

    it('Calling on for one number, or unknown for all → no issue', () => {
      const mixed: Readiness = {
        ...READINESS_MISSING,
        calling: [
          ...READINESS_MISSING.calling,
          {
            channelId: 42,
            displayPhoneNumber: '+1 555 0199',
            state: 'enabled',
          },
        ],
      };
      expect(rulesOf(calling, mixed)).toEqual([]);
      expect(rulesOf(calling, READINESS_UNKNOWN)).toEqual([]);
    });
  });
});
