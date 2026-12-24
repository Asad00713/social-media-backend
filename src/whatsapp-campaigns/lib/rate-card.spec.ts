import { costOf, marketOf } from './rate-card';

describe('marketOf', () => {
  it.each([
    ['+923001234567', 'Pakistan'],
    ['+447911123456', 'United Kingdom'],
    ['+12125550123', 'North America'],
    ['+14165550123', 'North America'],
    ['+18765550123', 'Rest of Latin America'],
    ['+77011234567', 'Kazakhstan'],
    ['+79161234567', 'Russia'],
    ['+254712345678', 'Rest of Africa'],
    ['+3545551234', 'Other'],
    ['not a phone', 'Other'],
  ])('%s is %s', (phone, market) => {
    expect(marketOf(phone)).toBe(market);
  });
});

describe('costOf', () => {
  const phones = ['+923001234567', '+923001234568', '+447911123456'];

  it('adds each market at its own rate, most people first', () => {
    const cost = costOf(phones, 'MARKETING', '2026-12-24');
    expect(cost.markets).toEqual([
      { market: 'Pakistan', people: 2, rate: 0.0473 },
      { market: 'United Kingdom', people: 1, rate: 0.0635 },
    ]);
    expect(cost.usd).toBe(0.1581);
  });

  it('uses the utility rate for a utility template', () => {
    expect(costOf(phones, 'UTILITY', '2026-12-24').usd).toBe(0.052);
  });

  it('uses the card of the day it is sent on', () => {
    const india = ['+919812345678'];
    expect(costOf(india, 'MARKETING', '2026-12-31').usd).toBe(0.0118);
    expect(costOf(india, 'MARKETING', '2027-01-01').usd).toBe(0.009);
    // What the new card doesn't name stays as it was.
    expect(costOf(phones, 'MARKETING', '2027-01-01').usd).toBe(0.1581);
  });

  it('costs nothing for nobody', () => {
    expect(costOf([], 'MARKETING', '2026-12-24')).toEqual({
      usd: 0,
      markets: [],
    });
  });
});
