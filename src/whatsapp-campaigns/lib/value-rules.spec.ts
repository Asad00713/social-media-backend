import type { SendableRow } from '../../whatsapp-templates/lib/template-send';
import type { BlankRule, MessageRules } from '../types/message-rules';
import {
  dayInWords,
  messageIssues,
  offerEndOf,
  resolveValues,
} from './value-rules';

const row: SendableRow = {
  id: 't1',
  name: 'winter_sale',
  language: 'en_US',
  category: 'MARKETING',
  parameterFormat: 'POSITIONAL',
  components: [
    {
      type: 'BODY',
      text: 'Hi {{1}}, {{2}} off until {{3}}.',
      example: { body_text: [['Amina', '20%', 'January 5']] },
    },
  ],
  templateType: null,
  spec: null,
};
const body = (key: string, rule: BlankRule['rule']): BlankRule => ({
  component: 'BODY',
  key,
  rule,
});
const rules = (fallback: string): MessageRules => ({
  blanks: [
    body('1', { from: 'contact', field: 'first_name', fallback }),
    body('2', { from: 'same', text: '20%' }),
    body('3', { from: 'date', date: '2027-01-05' }),
  ],
});
const valuesFor = (name: string | null) =>
  resolveValues(
    rules('there'),
    { name, email: null, phone: '+923001234567' },
    'en_US',
  ).variables.map((v) => v.value);

describe('resolveValues', () => {
  it("fills each blank for one person, in the template's language", () => {
    expect(valuesFor('Amina Khan')).toEqual(['Amina', '20%', 'January 5']);
  });

  it('uses the fallback for someone without a name', () => {
    expect(valuesFor(null)[0]).toBe('there');
    expect(valuesFor('   ')[0]).toBe('there');
  });

  it('cleans a name Meta would refuse', () => {
    expect(valuesFor('\n Amina\t Khan')[0]).toBe('Amina');
  });

  it('keeps the picture, the code and the end of the offer', () => {
    const extra = {
      header: { media: { link: 'https://cdn.example.com/a.jpg' } },
      copyCode: 'SAVE20',
      ltoExpiresAt: '2027-01-05T10:00:00Z',
    };
    const person = { name: null, email: null, phone: '+923001234567' };
    expect(resolveValues({ blanks: [], ...extra }, person, 'en')).toEqual({
      variables: [],
      ...extra,
    });
  });
});

describe('dayInWords', () => {
  it.each([
    ['en_US', 'January 5'],
    ['en', '5 January'],
    ['en_GB', '5 January'],
    ['de', '5. Januar'],
    ['not a language', '5 January'],
  ])('%s: %s', (language, text) => {
    expect(dayInWords('2027-01-05', language)).toBe(text);
  });

  it('is empty for a day that does not exist', () => {
    expect(dayInWords('2027-13-45', 'en')).toBe('');
  });
});

describe('messageIssues', () => {
  it('has none when every blank has a value for everyone', () => {
    expect(messageIssues(row, rules('there'))).toEqual([]);
  });

  it('finds the blank that is empty for someone without a name', () => {
    expect(messageIssues(row, rules(''))).toEqual([
      expect.objectContaining({ rule: 'value.required' }),
    ]);
  });

  it('finds the blanks nobody filled in', () => {
    expect(messageIssues(row, { blanks: [] })).toHaveLength(3);
  });

  describe('the code of a copy button', () => {
    const withCode: SendableRow = {
      ...row,
      components: [
        { type: 'BODY', text: 'Take it.' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'COPY_CODE', text: 'Copy', example: ['OLD10'] }],
        },
      ],
    };
    const issuesOf = (copyCode?: string) =>
      messageIssues(withCode, { blanks: [], copyCode }).map((i) => [
        i.path,
        i.rule,
      ]);

    it("is the template's own when none was chosen", () => {
      expect(issuesOf()).toEqual([]);
      expect(issuesOf('SAVE20')).toEqual([]);
    });

    it("is asked for once it is cleared, never the template's own", () => {
      expect(issuesOf('')).toEqual([['copyCode', 'value.required']]);
      expect(issuesOf('  ')).toEqual([['copyCode', 'value.required']]);
    });

    it('has only letters and numbers', () => {
      expect(issuesOf('20% OFF')).toEqual([['copyCode', 'value.format']]);
    });
  });
});

describe('offerEndOf', () => {
  it('is the earliest day, and the moment the countdown ends', () => {
    expect(offerEndOf({ blanks: [] })).toEqual({ on: null, at: null });
    expect(offerEndOf(rules('there'))).toEqual({ on: '2027-01-05', at: null });
    expect(
      offerEndOf({ ...rules('there'), ltoExpiresAt: '2027-01-03T22:00:00Z' }),
    ).toEqual({ on: '2027-01-05', at: new Date('2027-01-03T22:00:00Z') });
  });
});
