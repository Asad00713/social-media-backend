// The same cases as the frontend's `lib/phone.test.ts`, plus the numbers that
// split the two sides before (`max` metadata refused the 555-01xx range).

import { PHONE_MAX } from '../whatsapp-template-limits';
import { isTemplatePhone, parseWhatsAppNumber } from './template-phone';
import { READINESS_OK, specWith } from './__fixtures__/rules.fixtures';
import { validateTemplateSpec } from './whatsapp-template-rules';
import { isWhatsAppNumber } from './whatsapp-template-rules-fields';

describe('parseWhatsAppNumber (frontend parity)', () => {
  it('accepts an international number and returns both forms', () => {
    expect(parseWhatsAppNumber('+1 415 555 2671')).toEqual({
      ok: true,
      e164: '+14155552671',
      international: '+1 415 555 2671',
    });
    expect(parseWhatsAppNumber('+92 300 1234567')).toMatchObject({
      ok: true,
      e164: '+923001234567',
    });
  });

  it('needs a country when the number has no "+"', () => {
    expect(parseWhatsAppNumber('4155552671')).toEqual({
      ok: false,
      reason: 'no-country',
    });
    expect(parseWhatsAppNumber('4155552671', 'US')).toMatchObject({
      ok: true,
      e164: '+14155552671',
    });
  });

  it('rejects a number that is too short or not a number', () => {
    expect(parseWhatsAppNumber('+1 123')).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(parseWhatsAppNumber('call me')).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('treats blank input as empty', () => {
    expect(parseWhatsAppNumber('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(parseWhatsAppNumber('')).toEqual({ ok: false, reason: 'empty' });
  });

  it('rejects a number longer than the E.164 cap', () => {
    expect(parseWhatsAppNumber(`+${'1'.repeat(PHONE_MAX)}`)).toEqual({
      ok: false,
      reason: 'too-long',
    });
  });
});

describe('isTemplatePhone', () => {
  it.each([
    '+12025550134', // the golden table's number; `max` metadata refused it
    '+1 202 555 0134',
    '+14155552671',
    '+12133734253',
    '+923001234567',
    ' +12025550134 ',
  ])('accepts %s, as the frontend does', (n) => {
    expect(isTemplatePhone(n)).toBe(true);
    expect(isWhatsAppNumber(n)).toBe(true);
  });

  it.each([
    '',
    '   ',
    '555',
    '12025550134', // no "+": template buttons have no default country
    '+1 123',
    'call me',
    `+${'1'.repeat(PHONE_MAX)}`,
  ])('rejects %j, as the frontend does', (n) => {
    expect(isTemplatePhone(n)).toBe(false);
    expect(isWhatsAppNumber(n)).toBe(false);
  });
});

describe('the button.phone rule uses the shared check', () => {
  const withPhone = (phoneNumber: string) =>
    validateTemplateSpec(
      specWith({
        buttons: [{ type: 'PHONE_NUMBER', text: 'Call us', phoneNumber }],
      }),
      { readiness: READINESS_OK },
    ).filter((i) => i.rule === 'button.phone');

  it('passes +12025550134', () => {
    expect(withPhone('+12025550134')).toEqual([]);
  });

  it('flags +1 123 on buttons.0.phoneNumber', () => {
    expect(withPhone('+1 123')).toEqual([
      expect.objectContaining({ path: 'buttons.0.phoneNumber' }),
    ]);
  });
});
