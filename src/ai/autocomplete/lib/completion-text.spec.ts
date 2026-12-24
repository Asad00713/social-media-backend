import {
  MAX_COMPLETION_CHARS,
  cleanCompletion,
  shouldSkipInput,
} from './completion-text';

describe('shouldSkipInput', () => {
  it.each(['', '  ', 'ab', ' a b ', '\n\tx y'])(
    'skips %p: fewer than 3 non-space characters',
    (text) => {
      expect(shouldSkipInput(text)).toBe(true);
    },
  );

  it('answers from exactly 3 non-space characters', () => {
    expect(shouldSkipInput('a b c')).toBe(false);
    expect(shouldSkipInput('abc')).toBe(false);
  });

  it('skips when the text after the cursor starts with a letter (inside a word)', () => {
    expect(shouldSkipInput('Hello wor', 'ld')).toBe(true);
    expect(shouldSkipInput('Salam bh', 'ai')).toBe(true);
    expect(shouldSkipInput('Hello wor', 'ŝ')).toBe(true);
  });

  it('answers when the text after the cursor starts with a space, punctuation or nothing', () => {
    expect(shouldSkipInput('Hello wor', ' and more')).toBe(false);
    expect(shouldSkipInput('Hello wor', '.')).toBe(false);
    expect(shouldSkipInput('Hello wor', '')).toBe(false);
    expect(shouldSkipInput('Hello wor')).toBe(false);
  });
});

describe('cleanCompletion', () => {
  describe('the echoed tail', () => {
    it('drops a repeated partial word (mid-word continuation)', () => {
      expect(cleanCompletion('Hi th', 'there, how are you')).toBe(
        'ere, how are you',
      );
    });

    it('drops a repeated last word and keeps the space before the new one', () => {
      expect(cleanCompletion('I am', 'am going home')).toBe(' going home');
    });

    it('drops a repeat of the whole typed text', () => {
      expect(cleanCompletion('Thanks for', 'Thanks for reaching out')).toBe(
        ' reaching out',
      );
    });

    it('is case-insensitive', () => {
      expect(cleanCompletion('see you To', 'tomorrow then')).toBe(
        'morrow then',
      );
    });

    it('keeps a reply that only shares letters with the middle of a word', () => {
      // "lo" ends "Hello" but does not begin a word there.
      expect(cleanCompletion('Hello', 'lo there')).toBe('lo there');
    });

    it('does not strip a single repeated character', () => {
      expect(cleanCompletion('I need a', ' a lot more')).toBe(' a lot more');
    });

    it('is empty when the reply is only the echo', () => {
      expect(cleanCompletion('I am', 'am')).toBe('');
    });
  });

  describe('spacing', () => {
    it('keeps the leading space the model sent for a new word', () => {
      expect(cleanCompletion('Thanks for', ' your order')).toBe(' your order');
    });

    it('collapses several leading spaces to one', () => {
      expect(cleanCompletion('Thanks for', '   your order')).toBe(
        ' your order',
      );
    });

    it('drops the leading space after typed whitespace (never two spaces)', () => {
      expect(cleanCompletion('Thanks for ', ' your order')).toBe('your order');
    });

    it('adds a space after punctuation the model ran a word into', () => {
      expect(cleanCompletion('Hello,', 'how are you')).toBe(' how are you');
      expect(cleanCompletion('Done.', 'Next step')).toBe(' Next step');
    });

    it('adds no space when the model continues the word at the cursor', () => {
      expect(cleanCompletion('Salam bh', 'ai, kya haal hai')).toBe(
        'ai, kya haal hai',
      );
    });
  });

  describe('one line, one sentence, capped', () => {
    it('keeps only the first line', () => {
      expect(cleanCompletion('Thanks for', ' your order\nSecond line')).toBe(
        ' your order',
      );
    });

    it('skips leading blank lines rather than returning nothing', () => {
      expect(cleanCompletion('Thanks for', '\n\n your order')).toBe(
        ' your order',
      );
    });

    it('stops after the first sentence', () => {
      expect(
        cleanCompletion('Thanks for', ' your order. We ship tomorrow.'),
      ).toBe(' your order.');
      expect(cleanCompletion('Aap ka', ' order aa gaya hai۔ Shukriya')).toBe(
        ' order aa gaya hai۔',
      );
    });

    it(`caps at ${MAX_COMPLETION_CHARS} characters on a word boundary`, () => {
      const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
      const out = cleanCompletion('Start', ` ${words}`);
      expect(out.length).toBeLessThanOrEqual(MAX_COMPLETION_CHARS);
      expect(out.length).toBeGreaterThan(MAX_COMPLETION_CHARS - 10);
      expect(` ${words}`.startsWith(out)).toBe(true);
      expect(out.endsWith(' ')).toBe(false);
      // Cut between words, never inside one.
      expect(` ${words}`[out.length]).toBe(' ');
    });

    it('hard-cuts a single word longer than the cap', () => {
      const out = cleanCompletion('Start', 'x'.repeat(300));
      expect(out).toBe('x'.repeat(MAX_COMPLETION_CHARS));
    });
  });

  describe('quotes and filler', () => {
    it('unwraps a reply wrapped in quotes', () => {
      expect(cleanCompletion('Thanks for', ' "your order"')).toBe(
        ' your order',
      );
      expect(cleanCompletion('Thanks for', '“your order”')).toBe('your order');
    });

    it("keeps a leading apostrophe that is part of the word (it's)", () => {
      expect(cleanCompletion('it', "'s a great day")).toBe("'s a great day");
    });

    it('drops a leading ellipsis', () => {
      expect(cleanCompletion('Thanks for', '... your order')).toBe(
        ' your order',
      );
    });

    it.each(['', '   ', '\n', '""'])('is empty for the reply %p', (raw) => {
      expect(cleanCompletion('Thanks for', raw)).toBe('');
    });
  });
});
