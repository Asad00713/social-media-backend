import { ValidationPipe } from '@nestjs/common';
import { normalizeReactionEmoji } from '../services/inbox-reactions.service';
import { EditDmDto, isSingleEmoji, ReactDto } from './dm-message-actions.dto';

/** The same pipe main.ts installs globally. */
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

async function accepts(metatype: new () => object, body: unknown) {
  try {
    await pipe.transform(body, { type: 'body', metatype });
    return true;
  } catch {
    return false;
  }
}

describe('ReactDto', () => {
  it.each([
    ['👍'],
    ['❤️'],
    ['❤'], // Telegram's heart, no variation selector
    ['🤣'],
    ['👍🏽'], // skin tone
    ['👨‍👩‍👧'], // ZWJ family
    ['🇵🇰'], // flag
    ['1️⃣'], // keycap
    ['ℹ️'], // a letter-like symbol (U+2139) with VS16
    ['👨🏽‍👩🏽‍👧🏽'], // ZWJ family with skin tones, 14 UTF-16 units
    ['👨🏽‍👩🏽‍👧🏽‍👦🏽'], // four people with skin tones, 19 UTF-16 units
  ])('accepts one emoji %s', async (emoji) => {
    expect(await accepts(ReactDto, { emoji })).toBe(true);
  });

  it('accepts null (removes ours)', async () => {
    expect(await accepts(ReactDto, { emoji: null })).toBe(true);
  });

  it.each([
    ['missing', {}],
    ['empty', { emoji: '' }],
    ['two emoji', { emoji: '👍👍' }],
    ['a letter', { emoji: 'a' }],
    ['a word', { emoji: 'yes' }],
    ['emoji and text', { emoji: '👍 ok' }],
    ['a number', { emoji: 5 }],
    ['WhatsApp code text', { emoji: 'U+1F44D' }],
    // One grapheme (combining marks extend it), but 42 UTF-16 units.
    ['over 32 chars', { emoji: '👍' + '\u0301'.repeat(40) }],
    ['a custom Discord emoji', { emoji: '<:party:123456789>' }],
    ['a lone surrogate', { emoji: '\uD83D' }],
    ['an extra key', { emoji: '👍', actor: 'x' }],
  ])('refuses %s', async (_name, body) => {
    expect(await accepts(ReactDto, body)).toBe(false);
  });
});

describe('the DTO and storage agree on what an emoji is', () => {
  // Anything the DTO accepts is stored as is; anything storage keeps as is
  // passes the DTO. Otherwise a reaction reaches the platform and is never
  // stored, and the user can never take it away.
  it.each([
    ['👍'],
    ['❤'],
    ['❤️'],
    ['ℹ️'],
    ['Ⓜ️'],
    ['™️'],
    ['🏳️‍🌈'],
    ['👨🏽‍👩🏽‍👧🏽'],
    ['👨🏽‍👩🏽‍👧🏽‍👦🏽'],
    ['🇵🇰'],
    ['#️⃣'],
    ['👍👍'],
    ['👍🏽👍'],
    ['like'],
    ['42'],
    ['a'],
    ['<:party:123456789>'],
    ['\uD83D'],
    ['👍\uD83D'],
  ])('%s', (value) => {
    expect(normalizeReactionEmoji(value) === value).toBe(isSingleEmoji(value));
  });
});

describe('EditDmDto', () => {
  it('accepts text', async () => {
    expect(await accepts(EditDmDto, { text: 'fixed typo' })).toBe(true);
  });

  it('accepts 10000 chars', async () => {
    expect(await accepts(EditDmDto, { text: 'a'.repeat(10_000) })).toBe(true);
  });

  it.each([
    ['missing', {}],
    ['empty', { text: '' }],
    ['only whitespace', { text: '  \n\t ' }],
    ['over 10000 chars', { text: 'a'.repeat(10_001) }],
    ['not a string', { text: 12 }],
    ['an extra key', { text: 'x', attachments: [] }],
  ])('refuses %s', async (_name, body) => {
    expect(await accepts(EditDmDto, body)).toBe(false);
  });
});
