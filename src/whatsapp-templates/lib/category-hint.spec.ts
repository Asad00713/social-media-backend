import { specWith } from './__fixtures__/rules.fixtures';
import {
  bodyHash,
  findPromotionalPhrases,
  findPromotionalPhrasesIn,
} from './category-hint';
import { categoryHintOf } from './whatsapp-template-rules-checklist';

// The frontend's category-hint cases, plus the parity points of the
// reconcile list (#30): FNV-1a vectors, `gi` without `u`, separate texts.
describe('findPromotionalPhrases (spec §6.3)', () => {
  it('C6a finds “20% off” then “code”', () => {
    expect(
      findPromotionalPhrases(
        'Thanks for your order, {{1}}! Use code {{2}} for 20% off your next coffee.',
      ),
    ).toEqual(['20% off', 'code']);
  });

  it('code alone, not near a variable or CAPS, does not match', () => {
    expect(findPromotionalPhrases('Your area code changed')).toEqual([]);
  });

  it('code before an all-caps token, or right after “use”, matches', () => {
    expect(findPromotionalPhrases('Enter code THANKS20 at checkout')).toEqual([
      'code',
    ]);
    expect(findPromotionalPhrases('Please use code at checkout')).toEqual([
      'code',
    ]);
  });

  it('code before a short or mixed-case token does not match', () => {
    expect(findPromotionalPhrases('Your code is Abc12 or OK')).toEqual([]);
  });

  it('whole words only, read as written, once each, in list order', () => {
    expect(findPromotionalPhrases('freedom and dealer')).toEqual([]);
    expect(findPromotionalPhrases('SALE today. Get a Discount!')).toEqual([
      'Discount',
      'SALE',
    ]);
    expect(findPromotionalPhrases('free sale free')).toEqual(['sale', 'free']);
  });

  it('a phrase inside an earlier match is dropped', () => {
    expect(findPromotionalPhrases('Take 15 % off today')).toEqual(['15 % off']);
  });

  it('matches without the u flag: ASCII \\b, so “désale” holds “sale”', () => {
    expect(findPromotionalPhrases('désale')).toEqual(['sale']);
  });

  it('the percent phrase has no trailing \\b: “20% offer” gives “20% off”', () => {
    expect(findPromotionalPhrases('20% offer')).toEqual(['20% off']);
  });

  it('scans header and body on their own: no phrase spans the two', () => {
    expect(findPromotionalPhrasesIn(['Time to shop', 'now open'])).toEqual([]);
    expect(
      findPromotionalPhrasesIn(['Big SALE', 'sale and a discount']),
    ).toEqual(['discount', 'SALE']);
  });
});

describe('bodyHash', () => {
  it('matches the published FNV-1a 32-bit vectors', () => {
    expect(bodyHash('')).toBe('811c9dc5');
    expect(bodyHash('a')).toBe('e40c292c');
    expect(bodyHash('foobar')).toBe('bf9cf968');
  });

  it('hashes UTF-8 bytes, 8 lowercase hex digits', () => {
    expect(bodyHash('café ’')).toMatch(/^[0-9a-f]{8}$/);
    expect(bodyHash('Hello')).not.toBe(bodyHash('Hello!'));
  });
});

describe('categoryHintOf', () => {
  it('reads a UTILITY header and body; a MARKETING template gets none', () => {
    const utility = specWith({
      category: 'UTILITY',
      header: { format: 'TEXT', text: 'Flash sale' },
      body: { text: 'Your order shipped.' },
    });
    expect(categoryHintOf(utility)).toEqual({
      matches: ['sale'],
      isDismissed: false,
    });
    expect(
      categoryHintOf({ ...utility, category: 'MARKETING' }).matches,
    ).toEqual([]);
  });

  it('is dismissed only for the exact body that was kept', () => {
    const body = 'Thanks! Use code {{1}} next time.';
    const kept = specWith({
      category: 'UTILITY',
      body: { text: body },
      categoryHintDismissedFor: bodyHash(body),
    });
    expect(categoryHintOf(kept).isDismissed).toBe(true);
    expect(
      categoryHintOf({ ...kept, body: { text: `${body} ` } }).isDismissed,
    ).toBe(false);
  });
});
