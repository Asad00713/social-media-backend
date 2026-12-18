import { PgDialect } from 'drizzle-orm/pg-core';
import {
  IMPORTED_METADATA_KEY,
  NOT_IMPORTED_RAW,
  isImportedMetadata,
  notImported,
} from './imported';

describe('isImportedMetadata', () => {
  it('is true only for imported === true', () => {
    expect(isImportedMetadata({ imported: true })).toBe(true);
    expect(isImportedMetadata({ imported: 'true' })).toBe(false);
    expect(isImportedMetadata({ imported: false })).toBe(false);
    expect(isImportedMetadata({})).toBe(false);
    expect(isImportedMetadata(null)).toBe(false);
    expect(isImportedMetadata(undefined)).toBe(false);
    expect(isImportedMetadata('imported')).toBe(false);
  });

  it('uses the "imported" key', () => {
    expect(IMPORTED_METADATA_KEY).toBe('imported');
  });
});

describe('not-imported predicates', () => {
  const dialect = new PgDialect();

  it('notImported() reads the metadata column and is NULL-safe', () => {
    const { sql: text } = dialect.sqlToQuery(notImported());
    expect(text).toContain(`"metadata"->>'imported'`);
    expect(text).toContain(`IS DISTINCT FROM 'true'`);
  });

  it('NOT_IMPORTED_RAW is the unaliased NULL-safe form', () => {
    const { sql: text } = dialect.sqlToQuery(NOT_IMPORTED_RAW);
    expect(text).toBe("(metadata->>'imported') IS DISTINCT FROM 'true'");
  });
});
