import type { CleanContact } from './contact-rules';
import { planBatch, type ExistingContact } from './contact-merge';

const existing = (o: Partial<ExistingContact> & { id: string }) => ({
  name: null,
  phoneE164: null,
  email: null,
  tags: [],
  ...o,
});
const row = (o: Partial<CleanContact>): CleanContact => ({
  name: null,
  phoneE164: null,
  email: null,
  tags: [],
  ...o,
});

describe('planBatch', () => {
  it('fills only empty fields', () => {
    const plan = planBatch(
      [
        row({
          phoneE164: '+923001234567',
          name: 'Ali Khan',
          email: 'ali@x.co',
          tags: ['lead'],
        }),
      ],
      [
        existing({
          id: 'c1',
          name: 'Ali',
          phoneE164: '+923001234567',
          tags: ['VIP'],
        }),
      ],
    );
    expect(plan.inserts).toEqual([]);
    expect(plan.updates).toEqual([
      {
        id: 'c1',
        name: 'Ali',
        phoneE164: '+923001234567',
        email: 'ali@x.co',
        tags: ['VIP', 'lead'],
      },
    ]);
    expect(plan.outcomes).toEqual(['updated']);
  });

  it('never overwrites a name or an email', () => {
    const plan = planBatch(
      [row({ phoneE164: '+923001234567', name: 'Bob', email: 'b@x.co' })],
      [
        existing({
          id: 'c1',
          name: 'Ali',
          phoneE164: '+923001234567',
          email: 'a@x.co',
        }),
      ],
    );
    expect(plan.updates).toEqual([]);
    expect(plan.inserts).toEqual([]);
    expect(plan.outcomes).toEqual(['unchanged']);
  });

  it('matches by phone first, then by email', () => {
    const plan = planBatch(
      [row({ email: 'ALI@X.co', phoneE164: '+923001234567' })],
      [existing({ id: 'c1', email: 'ali@x.co' })],
    );
    expect(plan.inserts).toEqual([]);
    expect(plan.updates).toEqual([
      {
        id: 'c1',
        name: null,
        phoneE164: '+923001234567',
        email: 'ali@x.co',
        tags: [],
      },
    ]);
    expect(plan.outcomes).toEqual(['updated']);
  });

  it('does not copy an email that another contact owns', () => {
    const plan = planBatch(
      [row({ phoneE164: '+923001234567', email: 'b@x.co' })],
      [
        existing({ id: 'A', phoneE164: '+923001234567' }),
        existing({ id: 'B', email: 'b@x.co' }),
      ],
    );
    expect(plan.updates).toEqual([]);
    expect(plan.outcomes).toEqual(['unchanged']);
  });

  it('still updates A with other fields when its email is owned elsewhere', () => {
    const plan = planBatch(
      [row({ phoneE164: '+923001234567', email: 'B@x.co', name: 'Al' })],
      [
        existing({ id: 'A', phoneE164: '+923001234567' }),
        existing({ id: 'B', email: 'b@x.co' }),
      ],
    );
    expect(plan.updates).toEqual([
      {
        id: 'A',
        name: 'Al',
        phoneE164: '+923001234567',
        email: null,
        tags: [],
      },
    ]);
  });

  it('merges in-batch duplicates into the pending insert', () => {
    const plan = planBatch(
      [
        row({ phoneE164: '+923001234567', tags: ['a'] }),
        row({
          phoneE164: '+923001234567',
          tags: ['b'],
          email: 'a@x.co',
          name: 'Ali',
        }),
      ],
      [],
    );
    expect(plan.inserts).toEqual([
      {
        name: 'Ali',
        phoneE164: '+923001234567',
        email: 'a@x.co',
        tags: ['a', 'b'],
      },
    ]);
    expect(plan.updates).toEqual([]);
    expect(plan.outcomes).toEqual(['created', 'updated']);
  });

  it('merges an in-batch duplicate found by email', () => {
    const plan = planBatch(
      [row({ email: 'a@x.co' }), row({ email: 'A@X.co', tags: ['t'] })],
      [],
    );
    expect(plan.inserts).toHaveLength(1);
    expect(plan.outcomes).toEqual(['created', 'updated']);
  });

  it('reports a repeat that adds nothing as unchanged', () => {
    const plan = planBatch(
      [
        row({ phoneE164: '+923001234567' }),
        row({ phoneE164: '+923001234567' }),
      ],
      [],
    );
    expect(plan.outcomes).toEqual(['created', 'unchanged']);
  });

  it('dedupes updates by contact id', () => {
    const plan = planBatch(
      [
        row({ phoneE164: '+923001234567', tags: ['a'] }),
        row({ phoneE164: '+923001234567', tags: ['b'] }),
      ],
      [existing({ id: 'c1', phoneE164: '+923001234567' })],
    );
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0].tags).toEqual(['a', 'b']);
    expect(plan.outcomes).toEqual(['updated', 'updated']);
  });

  it('stops tags at 20, existing ones first', () => {
    const old = Array.from({ length: 19 }, (_, i) => `old${i}`);
    const plan = planBatch(
      [row({ phoneE164: '+923001234567', tags: ['n1', 'n2', 'n3'] })],
      [existing({ id: 'c1', phoneE164: '+923001234567', tags: old })],
    );
    expect(plan.updates[0].tags).toEqual([...old, 'n1']);
    expect(plan.updates[0].tags).toHaveLength(20);
  });

  it('does not mutate the existing contacts it was given', () => {
    const ex = existing({ id: 'c1', phoneE164: '+923001234567' });
    planBatch([row({ phoneE164: '+923001234567', name: 'Ali' })], [ex]);
    expect(ex.name).toBeNull();
  });

  it('lines the outcomes up with the rows', () => {
    const rows = [
      row({ phoneE164: '+923001234567' }),
      row({ email: 'x@y.co' }),
      row({ phoneE164: '+923001234567', name: 'N' }),
    ];
    const plan = planBatch(rows, []);
    expect(plan.outcomes).toHaveLength(rows.length);
  });
});
