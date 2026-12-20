import type { HttpException } from '@nestjs/common';
import {
  canonicalTags,
  cleanImportRow,
  cleanManualContact,
  cleanTags,
  phoneSearchDigits,
  sourceOfImport,
  toCountry,
} from './contact-rules';

describe('cleanImportRow', () => {
  it('reads a national number with the default country', () => {
    const r = cleanImportRow({ phone: '03001234567' }, 'PK');
    expect(r.ok && r.contact.phoneE164).toBe('+923001234567');
  });

  it('lets + beat the default country', () => {
    const r = cleanImportRow({ phone: '+44 20 7946 0958' }, 'PK');
    expect(r.ok && r.contact.phoneE164).toBe('+442079460958');
  });

  it('never guesses a country for a number without +', () => {
    expect(cleanImportRow({ phone: '03001234567' })).toEqual({
      ok: false,
      reason: 'phone_invalid',
    });
  });

  it('keeps a row with a bad phone and a good email', () => {
    const r = cleanImportRow({ phone: '12', email: 'a@b.co' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.contact.phoneE164).toBeNull();
      expect(r.contact.email).toBe('a@b.co');
    }
  });

  it('keeps a row with a bad email and a good phone', () => {
    const r = cleanImportRow({ email: 'nope', phone: '+923001234567' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.contact.email).toBeNull();
      expect(r.contact.phoneE164).toBe('+923001234567');
    }
  });

  it('rejects a row with only a bad email, or with neither field', () => {
    expect(cleanImportRow({ email: 'nope' })).toEqual({
      ok: false,
      reason: 'email_invalid',
    });
    expect(cleanImportRow({ name: 'Ali' })).toEqual({
      ok: false,
      reason: 'no_phone_or_email',
    });
    expect(cleanImportRow({ phone: '12' })).toEqual({
      ok: false,
      reason: 'phone_invalid',
    });
  });

  it('trims the email and keeps its case', () => {
    const r = cleanImportRow({ email: ' A@B.co ' });
    expect(r.ok && r.contact.email).toBe('A@B.co');
  });

  it('trims the name and treats an empty one as null', () => {
    const named = cleanImportRow({ name: '  Ali ', email: 'a@b.co' });
    expect(named.ok && named.contact.name).toBe('Ali');
    const blank = cleanImportRow({ name: '   ', email: 'a@b.co' });
    expect(blank.ok && blank.contact.name).toBeNull();
  });

  it('carries optedIn through, defaulting to false', () => {
    const yes = cleanImportRow({ email: 'a@b.co', optedIn: true });
    expect(yes.ok && yes.optedIn).toBe(true);
    const missing = cleanImportRow({ email: 'a@b.co' });
    expect(missing.ok && missing.optedIn).toBe(false);
  });

  it('cleans the tags of a row', () => {
    const r = cleanImportRow({ email: 'a@b.co', tags: [' VIP', 'vip', ''] });
    expect(r.ok && r.contact.tags).toEqual(['VIP']);
  });
});

describe('cleanTags and canonicalTags', () => {
  it('trims, drops empties and dedupes case-insensitively, first casing wins', () => {
    expect(cleanTags([' VIP', 'vip', '', 'Lead'])).toEqual(['VIP', 'Lead']);
    expect(cleanTags(undefined)).toEqual([]);
  });

  it('maps a tag to the stored casing when one is known', () => {
    expect(canonicalTags(['vip', 'New'], new Map([['vip', 'VIP']]))).toEqual([
      'VIP',
      'New',
    ]);
  });
});

describe('phoneSearchDigits', () => {
  it('keeps the digits and strips leading zeros', () => {
    expect(phoneSearchDigits('0300 123')).toBe('300123');
    expect(phoneSearchDigits('+92 300')).toBe('92300');
    expect(phoneSearchDigits('Ali')).toBe('');
  });
});

describe('cleanManualContact', () => {
  it('asks for a phone or an email', () => {
    expect(cleanManualContact({})).toEqual({
      ok: false,
      issues: [
        {
          path: 'phone',
          rule: 'contact.required',
          message: 'Add a phone number or an email.',
        },
      ],
    });
  });

  it('never drops a bad phone quietly', () => {
    expect(cleanManualContact({ phone: '12' })).toEqual({
      ok: false,
      issues: [
        {
          path: 'phone',
          rule: 'phone.invalid',
          message: 'Enter a valid phone number with its country code.',
        },
      ],
    });
  });

  it('never drops a bad email quietly', () => {
    expect(cleanManualContact({ email: 'x' })).toEqual({
      ok: false,
      issues: [
        {
          path: 'email',
          rule: 'email.invalid',
          message: 'Enter a valid email address.',
        },
      ],
    });
  });

  it('reports both fields when both are bad', () => {
    const r = cleanManualContact({ phone: '12', email: 'x' });
    expect(!r.ok && r.issues.map((i) => i.rule)).toEqual([
      'phone.invalid',
      'email.invalid',
    ]);
  });

  it('accepts a good contact and cleans it', () => {
    const r = cleanManualContact(
      { name: ' Ali ', phone: '03001234567', tags: ['a', 'A'] },
      'PK',
    );
    expect(r).toEqual({
      ok: true,
      contact: {
        name: 'Ali',
        phoneE164: '+923001234567',
        email: null,
        tags: ['a'],
      },
    });
  });
});

describe('toCountry', () => {
  it('passes undefined through and accepts a supported code', () => {
    expect(toCountry(undefined)).toBeUndefined();
    expect(toCountry('PK')).toBe('PK');
  });

  it('throws a 422 country.invalid for an unsupported code', () => {
    let thrown: HttpException | undefined;
    try {
      toCountry('ZZ');
    } catch (e) {
      thrown = e as HttpException;
    }
    expect(thrown?.getStatus()).toBe(422);
    const body = thrown?.getResponse() as {
      details: { issues: unknown[] };
    };
    expect(body.details.issues[0]).toEqual({
      path: 'defaultCountry',
      rule: 'country.invalid',
      message: 'That country isn’t supported.',
    });
  });
});

describe('sourceOfImport', () => {
  it('maps the format, and only a csv can be a Google csv', () => {
    expect(sourceOfImport('csv', true)).toBe('google_csv');
    expect(sourceOfImport('csv', false)).toBe('csv');
    expect(sourceOfImport('vcard', true)).toBe('vcard');
    expect(sourceOfImport('vcard', false)).toBe('vcard');
  });
});
