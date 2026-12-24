// Who gets a campaign and who is left out, with one reason each.
// Hand-written: these are this product's rules on top of Meta's.

import { countryOf } from './phone-country';

/**
 * In the order they are checked: a person counts under the first that fits.
 * `no_opt_in` is last because it is the only one the user can fix: whoever is
 * left with that reason really is added once they confirm it.
 */
export const LEFT_OUT_REASONS = [
  'removed',
  'tag',
  'no_phone',
  'us_number',
  'stopped',
  'recent',
  'no_opt_in',
] as const;
export type LeftOutReason = (typeof LEFT_OUT_REASONS)[number];

export interface AudiencePerson {
  contactId: string;
  name: string | null;
  email: string | null;
  /** E.164. */
  phone: string | null;
  /** The lists that hold this person: a source id, or `contacts` for picks. */
  lists: string[];
  isRemoved: boolean;
  hasLeftOutTag: boolean;
  hasStopped: boolean;
  /** Messaged by a campaign in the last N days; false when that is off. */
  isRecent: boolean;
  hasOptIn: boolean;
}

export interface AudienceSummary {
  /** The lists added up: someone in two lists counts twice. */
  chosen: number;
  /** How many of those are the same person again. */
  repeated: number;
  leftOut: Record<LeftOutReason, number>;
  leftOutTotal: number;
  /** Who gets the message. */
  people: number;
  /** Of those who get it, how many have no name, or no email. */
  missing: { name: number; email: number };
}

/** Parsing is slow for a long list, so only a +1 number is parsed. */
export const isUsNumber = (phone: string): boolean =>
  phone.startsWith('+1') && countryOf(phone) === 'US';

/** Why this person is left out, or null when they get the message. */
export function reasonOf(
  person: AudiencePerson,
  rules: { isMarketing: boolean },
): LeftOutReason | null {
  if (person.isRemoved) return 'removed';
  if (person.hasLeftOutTag) return 'tag';
  if (!person.phone) return 'no_phone';
  // Meta doesn't deliver marketing messages to US numbers. Canada, also +1, is fine.
  if (rules.isMarketing && isUsNumber(person.phone)) return 'us_number';
  if (person.hasStopped) return 'stopped';
  if (person.isRecent) return 'recent';
  if (!person.hasOptIn) return 'no_opt_in';
  return null;
}

export interface SortedAudience {
  getting: AudiencePerson[];
  leftOut: { person: AudiencePerson; reason: LeftOutReason }[];
  summary: AudienceSummary;
}

export function sortAudience(
  people: AudiencePerson[],
  rules: { isMarketing: boolean },
): SortedAudience {
  const getting: AudiencePerson[] = [];
  const leftOut: SortedAudience['leftOut'] = [];
  const counts = Object.fromEntries(
    LEFT_OUT_REASONS.map((r) => [r, 0]),
  ) as Record<LeftOutReason, number>;
  let chosen = 0;

  for (const person of people) {
    chosen += person.lists.length;
    const reason = reasonOf(person, rules);
    if (reason === null) {
      getting.push(person);
    } else {
      leftOut.push({ person, reason });
      counts[reason] += 1;
    }
  }

  const without = (field: 'name' | 'email') =>
    getting.filter((p) => !p[field]?.trim()).length;
  return {
    getting,
    leftOut,
    summary: {
      chosen,
      repeated: chosen - people.length,
      leftOut: counts,
      leftOutTotal: leftOut.length,
      people: getting.length,
      missing: { name: without('name'), email: without('email') },
    },
  };
}
