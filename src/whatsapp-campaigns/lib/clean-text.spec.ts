import { cleanJson, cleanText } from './clean-text';

describe('cleanText', () => {
  it('drops a NUL and half an emoji, and keeps whole ones', () => {
    expect(cleanText('a\0b \ud83d c 🎁 سلام\n')).toBe('ab  c 🎁 سلام\n');
  });

  it('cleans every string inside a value', () => {
    expect(cleanJson({ a: ['x\0', { b: '\udc00y' }], n: 1, z: null })).toEqual({
      a: ['x', { b: 'y' }],
      n: 1,
      z: null,
    });
  });
});
