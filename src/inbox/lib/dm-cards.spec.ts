import {
  contactCardOf,
  contactTextOf,
  locationTextOf,
  sharedLocationOf,
} from './dm-cards';

describe('sharedLocationOf', () => {
  it('keeps finite coordinates in range, trims name and address', () => {
    expect(
      sharedLocationOf({
        latitude: 31.5204,
        longitude: 74.3587,
        name: '  Daybreak Cafe ',
        address: '12 Elm St',
      }),
    ).toEqual({
      latitude: 31.5204,
      longitude: 74.3587,
      name: 'Daybreak Cafe',
      address: '12 Elm St',
    });
  });

  it('a blank or non-text name / address reads null', () => {
    expect(
      sharedLocationOf({ latitude: 0, longitude: 0, name: '  ', address: 5 }),
    ).toEqual({ latitude: 0, longitude: 0, name: null, address: null });
  });

  it('reads a numeric string as its number', () => {
    expect(
      sharedLocationOf({ latitude: '-33.86', longitude: '151.2' }),
    ).toMatchObject({ latitude: -33.86, longitude: 151.2 });
  });

  it.each([
    ['missing latitude', { longitude: 1 }],
    ['missing longitude', { latitude: 1 }],
    ['NaN', { latitude: NaN, longitude: 1 }],
    ['Infinity', { latitude: 1, longitude: Infinity }],
    ['latitude past 90', { latitude: 90.5, longitude: 1 }],
    ['longitude past -180', { latitude: 1, longitude: -180.1 }],
    ['blank string', { latitude: '', longitude: 1 }],
    ['boolean', { latitude: true, longitude: 1 }],
    ['null', null],
    ['an array', [1, 2]],
  ])('%s → null', (_label, raw) => {
    expect(sharedLocationOf(raw)).toBeNull();
  });

  it('cuts a very long name', () => {
    const loc = sharedLocationOf({
      latitude: 1,
      longitude: 1,
      name: 'n'.repeat(2000),
    });
    expect(loc?.name).toHaveLength(500);
  });
});

describe('contactCardOf', () => {
  it('keeps the name, normalises phones, keeps real emails', () => {
    expect(
      contactCardOf({
        name: ' John Smith ',
        phones: ['+1 (650) 555-1234', '0300 1234567'],
        emails: [' john@example.com ', 'not-an-email'],
      }),
    ).toEqual({
      name: 'John Smith',
      phones: ['+16505551234', '03001234567'],
      emails: ['john@example.com'],
    });
  });

  it('reads a phone up to its extension, not the extension as more digits', () => {
    expect(
      contactCardOf({
        name: 'A',
        phones: [
          '+44 20 7946 0958 ext 123',
          '+44 20 7946 0959 ext. 4',
          '+1 650 555 1234 x12',
          '+1 650 555 1235 #9',
          '+1-650-555-1236;ext=77',
          '+1 650 555 1237 extension 5',
        ],
      })?.phones,
    ).toEqual([
      '+442079460958',
      '+442079460959',
      '+16505551234',
      '+16505551235',
      '+16505551236',
      '+16505551237',
    ]);
  });

  it('drops non-text items, too-short phones and duplicates', () => {
    expect(
      contactCardOf({
        name: 'A',
        phones: [12345, null, '+1', '650-555', '650555', { phone: '1' }],
        emails: ['a@b.co', 'a@b.co', 7, 'x @y.z'],
      }),
    ).toEqual({ name: 'A', phones: ['650555'], emails: ['a@b.co'] });
  });

  it('non-array lists read empty', () => {
    expect(
      contactCardOf({ name: 'A', phones: '123456', emails: undefined }),
    ).toEqual({ name: 'A', phones: [], emails: [] });
  });

  it.each([
    ['no name', { phones: ['123456'] }],
    ['blank name', { name: '   ', phones: ['123456'] }],
    ['non-text name', { name: 42, phones: [] }],
    ['null', null],
    ['an array', ['A']],
  ])('%s → null', (_label, raw) => {
    expect(contactCardOf(raw)).toBeNull();
  });

  it('keeps at most ten phones and ten emails', () => {
    const card = contactCardOf({
      name: 'A',
      phones: Array.from({ length: 15 }, (_, i) => `55500${i + 10}`),
      emails: Array.from({ length: 15 }, (_, i) => `u${i}@x.io`),
    });
    expect(card?.phones).toHaveLength(10);
    expect(card?.emails).toHaveLength(10);
  });
});

describe('snippet text', () => {
  const at = { latitude: 1, longitude: 2 };
  it('a location reads its name, else its address, else Location', () => {
    expect(locationTextOf({ ...at, name: 'Cafe', address: 'Elm' })).toBe(
      'Cafe',
    );
    expect(locationTextOf({ ...at, name: null, address: 'Elm' })).toBe('Elm');
    expect(locationTextOf({ ...at, name: null, address: null })).toBe(
      'Location',
    );
    expect(locationTextOf(null)).toBe('Location');
  });

  it('a contact reads its name, else Contact', () => {
    expect(contactTextOf({ name: 'Ana', phones: [], emails: [] })).toBe('Ana');
    expect(contactTextOf(null)).toBe('Contact');
  });
});
