// What a campaign costs at Meta, always an estimate ("About $51").
//
// Meta publishes its rates only as files, with no API, so the numbers are
// copied here from its USD list-rate files (read 2026-12-24):
// https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing
// The same rate applies on the Cloud API and the Marketing Messages API. Not
// counted: volume discounts, free messages in an open chat, and currencies
// other than USD. Meta bills the business itself, for delivered messages only.
//
// A NEW CARD: add it to CARDS with the day it starts. Never edit an old one.

import { countryOf } from './phone-country';

/** [marketing, utility], USD per message. */
type Rates = readonly [marketing: number, utility: number];

const FROM_2026_10 = {
  Argentina: [0.0618, 0.026],
  Bangladesh: [0.0732, 0.0037],
  Brazil: [0.0625, 0.0068],
  Chile: [0.0889, 0.02],
  Colombia: [0.0125, 0.0008],
  Egypt: [0.0644, 0.0036],
  France: [0.0859, 0.03],
  Germany: [0.1365, 0.055],
  'Hong Kong': [0.0732, 0.026],
  Hungary: [0.086, 0.035],
  India: [0.0118, 0.0014],
  Indonesia: [0.0411, 0.025],
  Iraq: [0.0341, 0.0079],
  Israel: [0.0353, 0.0053],
  Italy: [0.0795, 0.03],
  Kazakhstan: [0.0604, 0.018],
  Kuwait: [0.0792, 0.044],
  Malaysia: [0.086, 0.014],
  Mexico: [0.0397, 0.0085],
  Morocco: [0.0414, 0.023],
  Netherlands: [0.1597, 0.05],
  Nepal: [0.0732, 0.0034],
  Nigeria: [0.0516, 0.0067],
  Oman: [0.0341, 0.0247],
  Pakistan: [0.0473, 0.015],
  Peru: [0.0703, 0.03],
  Poland: [0.0366, 0.0122],
  Qatar: [0.0341, 0.012],
  Romania: [0.086, 0.029],
  Russia: [0.0802, 0.04],
  'Saudi Arabia': [0.0576, 0.0107],
  Singapore: [0.0732, 0.016],
  'South Africa': [0.0379, 0.0095],
  Spain: [0.0707, 0.02],
  'Sri Lanka': [0.0732, 0.002],
  Turkey: [0.0109, 0.0009],
  Ukraine: [0.086, 0.0298],
  'United Arab Emirates': [0.0576, 0.0157],
  'United Kingdom': [0.0635, 0.022],
  'North America': [0.025, 0.0034],
  'Rest of Africa': [0.0225, 0.004],
  'Rest of Asia Pacific': [0.0842, 0.0113],
  'Rest of Central & Eastern Europe': [0.086, 0.0212],
  'Rest of Latin America': [0.074, 0.0113],
  'Rest of Middle East': [0.0392, 0.0091],
  'Rest of Western Europe': [0.0592, 0.0171],
  Other: [0.0604, 0.0077],
} satisfies Record<string, Rates>;

export type Market = keyof typeof FROM_2026_10;

const FROM_2027_01: Record<Market, Rates> = {
  ...FROM_2026_10,
  Colombia: [0.0125, 0.002],
  India: [0.009, 0.0012],
  Indonesia: [0.0327, 0.0199],
};

const CARDS: { from: string; rates: Record<Market, Rates> }[] = [
  { from: '2027-01-01', rates: FROM_2027_01 },
  { from: '2026-10-01', rates: FROM_2026_10 },
];

const MARKET_BY_CODE: Record<string, Market> = {
  20: 'Egypt',
  27: 'South Africa',
  31: 'Netherlands',
  33: 'France',
  34: 'Spain',
  36: 'Hungary',
  39: 'Italy',
  40: 'Romania',
  44: 'United Kingdom',
  48: 'Poland',
  49: 'Germany',
  51: 'Peru',
  52: 'Mexico',
  54: 'Argentina',
  55: 'Brazil',
  56: 'Chile',
  57: 'Colombia',
  60: 'Malaysia',
  62: 'Indonesia',
  65: 'Singapore',
  90: 'Turkey',
  91: 'India',
  92: 'Pakistan',
  94: 'Sri Lanka',
  212: 'Morocco',
  234: 'Nigeria',
  380: 'Ukraine',
  852: 'Hong Kong',
  880: 'Bangladesh',
  964: 'Iraq',
  965: 'Kuwait',
  966: 'Saudi Arabia',
  968: 'Oman',
  971: 'United Arab Emirates',
  972: 'Israel',
  974: 'Qatar',
  977: 'Nepal',
};

const CODES_BY_REGION = {
  'Rest of Africa':
    '213 244 229 267 226 257 237 235 242 291 251 241 220 233 245 225 254 266 231 218 261 265 223 222 258 264 227 250 221 232 252 211 249 268 255 228 216 256 260 263',
  'Rest of Asia Pacific':
    '93 61 855 86 81 856 976 64 675 63 886 992 66 993 998 84',
  'Rest of Central & Eastern Europe':
    '355 374 994 375 359 385 420 995 30 371 370 373 389 381 421 386',
  'Rest of Western Europe': '43 32 45 358 353 47 351 46 41',
  'Rest of Latin America': '591 506 593 503 502 509 504 505 507 595 598 58',
  'Rest of Middle East': '973 962 961 967',
} satisfies Partial<Record<Market, string>>;

for (const [region, codes] of Object.entries(CODES_BY_REGION)) {
  for (const code of codes.split(' ')) MARKET_BY_CODE[code] = region as Market;
}

/** Countries that share a calling code with a country of another market. */
const MARKET_BY_COUNTRY: Record<string, Market> = {
  US: 'North America',
  CA: 'North America',
  DO: 'Rest of Latin America',
  JM: 'Rest of Latin America',
  PR: 'Rest of Latin America',
  KZ: 'Kazakhstan',
  RU: 'Russia',
};
const SHARED_CODES = new Set(['1', '7']);

/**
 * No calling code starts with another one, so the first match is the code.
 * Read from the digits because a list can hold 10,000 phones; only the shared
 * codes need the number parsed.
 */
export function marketOf(phoneE164: string): Market {
  const digits = phoneE164.slice(1);
  if (SHARED_CODES.has(digits[0])) {
    return MARKET_BY_COUNTRY[countryOf(phoneE164) ?? ''] ?? 'Other';
  }
  for (const length of [2, 3]) {
    const market = MARKET_BY_CODE[digits.slice(0, length)];
    if (market) return market;
  }
  return 'Other';
}

export interface CampaignCost {
  usd: number;
  /** Most people first. */
  markets: { market: Market; people: number; rate: number }[];
}

/** The cost of one message to each phone, on the card in force that day. */
export function costOf(
  phones: string[],
  category: 'MARKETING' | 'UTILITY',
  on: string,
): CampaignCost {
  const { rates } = CARDS.find((c) => c.from <= on) ?? CARDS[CARDS.length - 1];
  const people = new Map<Market, number>();
  for (const phone of phones) {
    const market = marketOf(phone);
    people.set(market, (people.get(market) ?? 0) + 1);
  }
  const markets = [...people]
    .map(([market, count]) => ({
      market,
      people: count,
      rate: rates[market][category === 'MARKETING' ? 0 : 1],
    }))
    .sort((a, b) => b.people - a.people || a.market.localeCompare(b.market));
  const usd = markets.reduce((sum, m) => sum + m.people * m.rate, 0);
  return { usd: Math.round(usd * 10_000) / 10_000, markets };
}
