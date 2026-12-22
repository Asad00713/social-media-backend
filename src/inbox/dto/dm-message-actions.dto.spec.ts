import { ValidationPipe } from '@nestjs/common';
import { EditDmDto, ReactDto } from './dm-message-actions.dto';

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
    // One grapheme (combining marks extend it), but 22 UTF-16 units.
    ['over 16 chars', { emoji: '👍' + '\u0301'.repeat(20) }],
    ['an extra key', { emoji: '👍', actor: 'x' }],
  ])('refuses %s', async (_name, body) => {
    expect(await accepts(ReactDto, body)).toBe(false);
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
