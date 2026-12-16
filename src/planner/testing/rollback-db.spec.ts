import { assertLocalDatabase, assertNotOwnerDatabase } from './rollback-db';

describe('assertLocalDatabase', () => {
  it('accepts plain localhost', () => {
    const url = 'postgres://u@localhost:5432/db';
    expect(assertLocalDatabase(url, {})).toBe(url);
    expect(assertLocalDatabase('postgres://u@127.0.0.1/db', {})).toBeTruthy();
  });

  it('refuses a non-local host', () => {
    expect(() =>
      assertLocalDatabase('postgres://u@prod.example.com/db', {}),
    ).toThrow(/non-local/);
  });

  it('refuses host= and hostaddr= overrides', () => {
    expect(() =>
      assertLocalDatabase(
        'postgres://u@localhost/db?host=prod.example.com',
        {},
      ),
    ).toThrow(/override/);
    expect(() =>
      assertLocalDatabase('postgres://u@localhost/db?hostaddr=10.0.0.1', {}),
    ).toThrow(/override/);
  });

  it('refuses a non-local PGHOST but allows a local one', () => {
    const url = 'postgres://u@localhost/db';
    expect(() =>
      assertLocalDatabase(url, { PGHOST: 'prod.example.com' }),
    ).toThrow(/PGHOST/);
    expect(assertLocalDatabase(url, { PGHOST: '127.0.0.1' })).toBe(url);
  });

  it('refuses a non-local PGHOSTADDR but allows 127.0.0.1', () => {
    const url = 'postgres://u@localhost/db';
    expect(() => assertLocalDatabase(url, { PGHOSTADDR: '10.0.0.1' })).toThrow(
      /PGHOSTADDR/,
    );
    expect(assertLocalDatabase(url, { PGHOSTADDR: '127.0.0.1' })).toBe(url);
  });
});

// No database needed: runs on every `jest`, so the guard itself is covered.
describe('assertNotOwnerDatabase', () => {
  it('refuses the owner database, whatever the host, case or query string', () => {
    for (const url of [
      'postgresql://u:p@localhost:5432/schedura',
      'postgresql://u:p@127.0.0.1:5432/Schedura?sslmode=disable',
      'postgresql://u:p@localhost/schedura',
    ]) {
      expect(() => assertNotOwnerDatabase(url)).toThrow(/"schedura"/);
    }
  });

  it('allows any other database name, including near misses', () => {
    for (const url of [
      'postgresql://u:p@localhost:5432/schedura_test',
      'postgresql://u:p@localhost:5432/myschedura',
      'postgresql://u:p@localhost:5432/postgres',
    ]) {
      expect(() => assertNotOwnerDatabase(url)).not.toThrow();
    }
  });

  it('throws when DATABASE_URL is unset', () => {
    expect(() => assertNotOwnerDatabase(undefined)).toThrow(/not set/);
  });

  it('assertLocalDatabase applies it, so every DB spec is covered', () => {
    expect(() =>
      assertLocalDatabase('postgresql://u:p@localhost:5432/schedura', {}),
    ).toThrow(/"schedura"/);
    expect(
      assertLocalDatabase('postgresql://u:p@localhost:5432/scratch', {}),
    ).toBeTruthy();
  });
});
