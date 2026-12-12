import { toPlainText } from './plain-text';

describe('toPlainText', () => {
  describe('removes the Markdown a model writes', () => {
    it.each([
      ['**bold**', 'Meet **Schedura** today', 'Meet Schedura today'],
      ['__bold__', 'Meet __Schedura__ today', 'Meet Schedura today'],
      ['*italic*', 'This is *really* good', 'This is really good'],
      ['_italic_', 'This is _really_ good', 'This is really good'],
      ['`code`', 'Run `npm start` now', 'Run npm start now'],
      ['# Heading', '# Big news\nWe launched.', 'Big news\nWe launched.'],
      ['### Heading', '### Big news', 'Big news'],
      ['a * bullet', '* one\n* two', '• one\n• two'],
      ['a + bullet', '+ one', '• one'],
      ['an indented bullet', '  * nested', '  • nested'],
      [
        '[label](url)',
        'Read [our guide](https://example.com/guide) now',
        'Read our guide https://example.com/guide now',
      ],
      [
        'bold across a whole line',
        '**Early access opens today.**',
        'Early access opens today.',
      ],
    ])('%s', (_name, input, expected) => {
      expect(toPlainText(input)).toBe(expected);
    });
  });

  describe('leaves ordinary text alone', () => {
    it.each([
      ['snake_case', 'set max_chars_body to 500'],
      ['an @handle with underscores', 'thanks @user_name_ for this'],
      ['a handle with an inner underscore pair', 'cc @_the_team_ and @a_b'],
      ['2*3*4', 'the answer is 2*3*4 = 24'],
      ['5 * 3 with spaces', 'that is 5 * 3 = 15'],
      ['#hashtags', 'New week #SmallBusiness #coffee_lovers'],
      ['a hashtag at line start', '#launch day is here'],
      [
        'a URL with underscores',
        'see https://example.com/my_page_name_here?x_y=1',
      ],
      ['a URL with asterisks', 'https://example.com/a*b*c'],
      ['a • bullet', '• already a bullet'],
      ['emoji and punctuation', 'Big day 🎉 — doors open at 9!'],
      ['a lone asterisk footnote', 'Free shipping*'],
    ])('%s', (_name, input) => {
      expect(toPlainText(input)).toBe(input);
    });
  });

  it('cleans a whole model reply in one pass', () => {
    const reply = [
      '# Meet **Schedura**',
      '',
      'Plan a week of posts in *one* sitting:',
      '* Draft once',
      '* Fit every channel',
      '',
      'Try it: [schedura.ai](https://schedura.ai) #SocialMedia @schedura_app',
    ].join('\n');
    expect(toPlainText(reply)).toBe(
      [
        'Meet Schedura',
        '',
        'Plan a week of posts in one sitting:',
        '• Draft once',
        '• Fit every channel',
        '',
        'Try it: schedura.ai https://schedura.ai #SocialMedia @schedura_app',
      ].join('\n'),
    );
  });

  it('is idempotent', () => {
    const once = toPlainText('**Hi** *there* `x` # Title');
    expect(toPlainText(once)).toBe(once);
  });
});
