import { limitOf, qualityLevelOf } from './messaging-health';

describe('limitOf', () => {
  it.each([
    ['TIER_50', 50],
    ['TIER_250', 250],
    ['TIER_2K', 2000],
    ['TIER_10K', 10000],
    ['TIER_100K', 100000],
  ])('%s is %d a day', (tier, perDay) => {
    expect(limitOf(tier)).toEqual({
      tier,
      perDay,
      isUnlimited: false,
      isSet: true,
    });
  });

  it('TIER_UNLIMITED has no number and is unlimited', () => {
    expect(limitOf('TIER_UNLIMITED')).toEqual({
      tier: 'TIER_UNLIMITED',
      perDay: null,
      isUnlimited: true,
      isSet: true,
    });
  });

  it('TIER_NOT_SET is not set', () => {
    expect(limitOf('TIER_NOT_SET')).toEqual({
      tier: 'TIER_NOT_SET',
      perDay: null,
      isUnlimited: false,
      isSet: false,
    });
  });

  it('an unknown tier keeps its name but invents no number', () => {
    expect(limitOf('TIER_FOO')).toEqual({
      tier: 'TIER_FOO',
      perDay: null,
      isUnlimited: false,
      isSet: true,
    });
  });

  it('null stays null', () => {
    expect(limitOf(null)).toBeNull();
  });
});

describe('qualityLevelOf', () => {
  it.each([
    ['GREEN', 'high'],
    ['YELLOW', 'medium'],
    ['RED', 'low'],
  ])('%s is %s', (rating, level) => {
    expect(qualityLevelOf(rating)).toBe(level);
  });

  it.each(['NA', 'UNKNOWN', 'PURPLE', null])('%s is unknown', (rating) => {
    expect(qualityLevelOf(rating)).toBe('unknown');
  });
});
