// Turns a campaign's rules into the values one person's message is sent with.
// Meta's payload itself is built by `compileSendComponents`, as for a single
// send. Hand-written: these are our own rules.

import {
  compileSendComponents,
  type SendableRow,
  type SendIssue,
} from '../../whatsapp-templates/lib/template-send';
import type { TemplateSendValues } from '../../whatsapp-templates/types/send-contract';
import type {
  ContactField,
  MessageRules,
  ValueRule,
} from '../types/message-rules';
import type { OfferEnd } from './day-plan';

export interface MessagePerson {
  name: string | null;
  email: string | null;
  /** E.164. */
  phone: string;
}

/** Someone saved with only a number: the weakest version of the message. */
const NAMELESS: MessagePerson = {
  name: null,
  email: null,
  phone: '+10000000000',
};

/** What a copy button's code can be, as when a template is made. */
const COPY_CODE = /^[A-Za-z0-9]+$/;

/** `en` alone writes "5 January"; `en_US` writes "January 5". */
const FALLBACK_LOCALE = 'en-GB';

/** Meta refuses line breaks, tabs and long runs of spaces in a value. */
const tidy = (v: string | null): string =>
  (v ?? '').replace(/\s+/g, ' ').trim();

export function fieldOf(person: MessagePerson, field: ContactField): string {
  switch (field) {
    case 'first_name':
      return tidy(person.name).split(' ')[0];
    case 'full_name':
      return tidy(person.name);
    case 'email':
      return tidy(person.email);
    case 'phone':
      return person.phone;
  }
}

function localeOf(language: string): string {
  const tag = language.replace(/_/g, '-');
  if (tag === 'en') return FALLBACK_LOCALE;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(tag)[0] ?? FALLBACK_LOCALE;
  } catch {
    return FALLBACK_LOCALE;
  }
}

/** A day in the words of the template's language: "5 January". */
export function dayInWords(date: string, language: string): string {
  const at = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return '';
  return new Intl.DateTimeFormat(localeOf(language), {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(at);
}

function textOf(
  rule: ValueRule,
  person: MessagePerson,
  language: string,
): string {
  switch (rule.from) {
    case 'same':
      return rule.text;
    case 'contact':
      return fieldOf(person, rule.field) || rule.fallback;
    case 'date':
      return dayInWords(rule.date, language);
  }
}

/** One person's values, in the shape a single send takes. */
export function resolveValues(
  rules: MessageRules,
  person: MessagePerson,
  language: string,
): TemplateSendValues {
  const values: TemplateSendValues = {
    variables: rules.blanks.map(({ component, key, buttonIndex, rule }) => ({
      component,
      key,
      ...(buttonIndex === undefined ? {} : { buttonIndex }),
      value: textOf(rule, person, language),
    })),
  };
  if (rules.header) values.header = rules.header;
  if (rules.copyCode !== undefined) values.copyCode = rules.copyCode;
  if (rules.ltoExpiresAt !== undefined)
    values.ltoExpiresAt = rules.ltoExpiresAt;
  return values;
}

/**
 * What still has to be filled in. Checked as someone without a name or email,
 * so a blank that would come out empty for them is found before sending.
 */
export function messageIssues(
  row: SendableRow,
  rules: MessageRules,
): SendIssue[] {
  const { issues } = compileSendComponents(
    row,
    resolveValues(rules, NAMELESS, row.language),
  );
  if (issues.some((i) => i.path === 'copyCode')) return issues;
  return [...issues, ...codeIssues(rules.copyCode)];
}

/**
 * A single send without a code falls back to the template's own. Here an empty
 * one means it was cleared: nobody may get a code that was taken out.
 */
function codeIssues(code: string | undefined): SendIssue[] {
  if (code === undefined || COPY_CODE.test(code.trim())) return [];
  return code.trim() === ''
    ? [
        {
          path: 'copyCode',
          rule: 'value.required',
          message: 'Add a value for the code.',
        },
      ]
    : [
        {
          path: 'copyCode',
          rule: 'value.format',
          message: 'The code can only have letters and numbers.',
        },
      ];
}

/** When the offer in the message ends: its earliest day, and its countdown. */
export function offerEndOf(rules: MessageRules): OfferEnd {
  const days = rules.blanks.flatMap(({ rule }) =>
    rule.from === 'date' ? [rule.date] : [],
  );
  const at = rules.ltoExpiresAt ? new Date(rules.ltoExpiresAt) : null;
  return {
    on: days.sort()[0] ?? null,
    at: at === null || Number.isNaN(at.getTime()) ? null : at,
  };
}
