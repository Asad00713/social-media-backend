import { normalizeWebLink } from './web-link';

describe('normalizeWebLink', () => {
  it.each([
    // The customer's link (2026-12-22): no scheme.
    ['www.universalflowhealing.one', 'https://www.universalflowhealing.one'],
    ['universalflowhealing.one', 'https://universalflowhealing.one'],
    ['example.com/shop?item=3#top', 'https://example.com/shop?item=3#top'],
    ['example.com:8080/p', 'https://example.com:8080/p'],
    ['//cdn.example.com/a', 'https://cdn.example.com/a'],
    // A scheme already there is kept, an http one included.
    ['https://example.com', 'https://example.com'],
    ['http://example.com', 'http://example.com'],
    // A mistyped scheme is repaired, not doubled.
    ['https//example.com', 'https://example.com'],
    ['https:/example.com', 'https://example.com'],
    ['https:example.com', 'https://example.com'],
    ['HTTPS://Example.com/Path', 'https://Example.com/Path'],
    // Pasted with spaces, wrapping or the end of a sentence.
    ['  www.example.com  ', 'https://www.example.com'],
    ['<https://example.com>', 'https://example.com'],
    ['"example.com"', 'https://example.com'],
    ['example.com.', 'https://example.com'],
    // A domain that starts with "http" is a domain, not a scheme.
    ['httpbin.org', 'https://httpbin.org'],
    ['https.example.com', 'https://https.example.com'],
  ])('reads %p as %p', (typed, expected) => {
    expect(normalizeWebLink(typed)).toBe(expected);
  });

  it.each([
    'mailto:hello@example.com',
    'javascript:alert(1)',
    'ftp://example.com',
    'localhost',
    'localhost:3000',
    'universalflowhealing',
    'example .com',
    'not a link',
    '',
    '   ',
  ])('refuses %p', (typed) => {
    expect(normalizeWebLink(typed)).toBeNull();
  });

  it('refuses what is not a string', () => {
    expect(normalizeWebLink(undefined)).toBeNull();
    expect(normalizeWebLink(42)).toBeNull();
  });
});
