import { reasonOf, sortAudience, type AudiencePerson } from './audience';

const person = (over: Partial<AudiencePerson> = {}): AudiencePerson => ({
  contactId: 'c1',
  name: 'Amina',
  email: 'a@example.com',
  phone: '+923001234567',
  lists: ['s1'],
  isRemoved: false,
  hasLeftOutTag: false,
  hasStopped: false,
  isRecent: false,
  hasOptIn: true,
  ...over,
});
const marketing = { isMarketing: true };

describe('reasonOf', () => {
  it('lets a person with a phone and an opt-in through', () => {
    expect(reasonOf(person(), marketing)).toBeNull();
  });

  it('names one reason, the first that fits', () => {
    const all = person({
      isRemoved: true,
      hasLeftOutTag: true,
      phone: null,
      hasStopped: true,
      isRecent: true,
      hasOptIn: false,
    });
    expect(reasonOf(all, marketing)).toBe('removed');
    expect(reasonOf({ ...all, isRemoved: false }, marketing)).toBe('tag');
    const rest = { ...all, isRemoved: false, hasLeftOutTag: false };
    expect(reasonOf(rest, marketing)).toBe('no_phone');
    const us = { ...rest, phone: '+12125550123' };
    expect(reasonOf(us, marketing)).toBe('us_number');
    expect(reasonOf(us, { isMarketing: false })).toBe('stopped');
    expect(reasonOf({ ...us, hasStopped: false }, { isMarketing: false })).toBe(
      'recent',
    );
  });

  it('says no opt-in only when that is the last thing in the way', () => {
    expect(reasonOf(person({ hasOptIn: false }), marketing)).toBe('no_opt_in');
    expect(
      reasonOf(person({ hasOptIn: false, hasStopped: true }), marketing),
    ).toBe('stopped');
  });

  it('does not take a Canadian number for a US one', () => {
    expect(reasonOf(person({ phone: '+14165550123' }), marketing)).toBeNull();
  });
});

describe('sortAudience', () => {
  it('counts a person in three lists once', () => {
    const { summary, getting } = sortAudience(
      [
        person({ lists: ['tag', 'file', 'contacts'] }),
        person({ contactId: 'c2' }),
      ],
      marketing,
    );
    expect(getting).toHaveLength(2);
    expect(summary).toMatchObject({ chosen: 4, repeated: 2, people: 2 });
  });

  it('adds up: chosen = getting + left out + repeated', () => {
    const { summary } = sortAudience(
      [
        person({ lists: ['a', 'b'] }),
        person({ contactId: 'c2', phone: null, lists: ['a', 'b'] }),
        person({ contactId: 'c3', hasOptIn: false }),
      ],
      marketing,
    );
    expect(summary.leftOut).toMatchObject({ no_phone: 1, no_opt_in: 1 });
    expect(summary.chosen).toBe(
      summary.people + summary.leftOutTotal + summary.repeated,
    );
  });

  it('counts missing names and emails among those who get it only', () => {
    const { summary } = sortAudience(
      [
        person({ name: '  ' }),
        person({ contactId: 'c2', email: null }),
        person({ contactId: 'c3', name: null, hasStopped: true }),
      ],
      marketing,
    );
    expect(summary.missing).toEqual({ name: 1, email: 1 });
  });
});
