import { BadRequestException } from '@nestjs/common';
import { decodeContactsCursor, encodeContactsCursor } from './contacts-cursor';

const ID = '0b9f3f0e-4c1a-4d6e-9a53-6f1d2a3b4c5d';

function mint(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

describe('contacts cursor', () => {
  it('round-trips a named key', () => {
    const c = { key: 'anna', id: ID };
    expect(decodeContactsCursor(encodeContactsCursor(c))).toEqual(c);
  });

  it('round-trips the unnamed tail (null key)', () => {
    const c = { key: null, id: ID };
    expect(decodeContactsCursor(encodeContactsCursor(c))).toEqual(c);
  });

  it('round-trips a key of exactly 255 characters', () => {
    const c = { key: 'a'.repeat(255), id: ID };
    expect(decodeContactsCursor(encodeContactsCursor(c))).toEqual(c);
  });

  it('round-trips a key that lower() lengthened past 255 characters', () => {
    const c = { key: 'i\u0307'.repeat(300), id: ID };
    expect(c.key.length).toBeGreaterThan(255);
    expect(decodeContactsCursor(encodeContactsCursor(c))).toEqual(c);
    const edge = { key: 'a'.repeat(1020), id: ID };
    expect(decodeContactsCursor(encodeContactsCursor(edge))).toEqual(edge);
  });

  it('is url-safe base64', () => {
    expect(encodeContactsCursor({ key: 'ünï ~?>', id: ID })).toMatch(
      /^[A-Za-z0-9_-]+$/,
    );
  });

  it.each([
    ['empty', ''],
    ['not base64url', 'abc+/=='],
    ['not json', Buffer.from('nope').toString('base64url')],
    ['json null', mint(null)],
    ['json array of a string', mint('x')],
    ['non-uuid id', mint({ k: 'anna', i: 'not-a-uuid' })],
    ['missing id', mint({ k: 'anna' })],
    ['numeric id', mint({ k: 'anna', i: 5 })],
    ['key is a number', mint({ k: 5, i: ID })],
    ['key is an object', mint({ k: {}, i: ID })],
    ['key missing', mint({ i: ID })],
    ['key over 1020 chars', mint({ k: 'a'.repeat(1021), i: ID })],
    ['key holding a NUL', mint({ k: 'an\u0000na', i: ID })],
  ])('rejects %s', (_label, raw) => {
    expect(() => decodeContactsCursor(raw)).toThrow(BadRequestException);
    expect(() => decodeContactsCursor(raw)).toThrow('Invalid cursor');
  });
});
