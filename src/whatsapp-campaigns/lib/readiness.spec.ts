import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import { readyMessages, readyProblems } from './readiness';

const template = (status = 'APPROVED') =>
  ({
    status,
    components: [{ type: 'BODY', text: 'Hello.' }],
    parameterFormat: 'POSITIONAL',
    category: 'MARKETING',
  }) as unknown as WhatsAppMessageTemplate;

const now = new Date('2027-01-04T10:00:00Z');
const base = { channelId: 1, people: 5, timeZone: 'UTC' };
const one = { template: template(), rules: { blanks: [] }, afterMs: 0 };

describe('readyProblems', () => {
  it('looks at every message', () => {
    const problems = (messages: (typeof one)[]) =>
      readyProblems({ ...base, messages }, now);
    expect(problems([one, one])).toEqual([]);
    expect(problems([one, { ...one, template: null as never }])).toEqual([
      'message',
    ]);
    expect(problems([one, { ...one, template: template('PAUSED') }])).toEqual([
      'template',
    ]);
    // Meta still reads it: it can wait for that.
    expect(problems([one, { ...one, template: template('PENDING') }])).toEqual(
      [],
    );
  });

  it('an offer has to last until its own message goes', () => {
    const offer = { blanks: [], ltoExpiresAt: '2027-01-06T10:00:00Z' };
    const [first, second] = readyMessages([
      {
        message: { position: 1, rules: offer, gapDays: null },
        template: template(),
      },
      {
        message: { position: 2, rules: offer, gapDays: 3 },
        template: template(),
      },
    ]);
    expect(readyProblems({ ...base, messages: [first] }, now)).toEqual([]);
    expect(readyProblems({ ...base, messages: [first, second] }, now)).toEqual([
      'offer_ended',
    ]);
  });

  it('a repeat needs its days, and an end after the first of them', () => {
    const when = (isSet: boolean, firstAt: Date | null) => ({
      sendMode: 'repeat' as const,
      startAt: null,
      repeat: { isSet, firstAt },
    });
    const check = (w: ReturnType<typeof when>) =>
      readyProblems({ ...base, messages: [one], when: w }, now);
    expect(check(when(false, null))).toEqual(['time']);
    expect(check(when(true, null))).toEqual(['time_passed']);
    expect(check(when(true, now))).toEqual([]);
  });
});
