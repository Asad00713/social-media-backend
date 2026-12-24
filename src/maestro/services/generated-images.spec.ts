import { generatedImageOf } from './generated-images';

const image = {
  url: 'https://media.example.com/ai.png',
  width: 1024,
  height: 1024,
  libraryItemId: 'lib-1',
  model: 'flux-2-dev',
  aspect: 'square',
};

describe('generatedImageOf', () => {
  it('keeps a success field by field', () => {
    expect(
      generatedImageOf('generate_image', {
        kind: 'generated_image',
        ok: true,
        image: { ...image, enhancedPrompt: 'HIDDEN' },
        prompt: 'a poster',
        extra: 'HIDDEN',
      }),
    ).toEqual({ prompt: 'a poster', ok: true, image });
  });

  it('keeps a failure with its message', () => {
    expect(
      generatedImageOf('generate_image', {
        kind: 'generated_image',
        ok: false,
        message: 'No credits left.',
        prompt: 'a poster',
      }),
    ).toEqual({ prompt: 'a poster', ok: false, message: 'No credits left.' });
  });

  it.each([
    [
      'another tool',
      'search_media',
      { kind: 'generated_image', ok: true, image },
    ],
    ['another kind', 'generate_image', { kind: 'media', items: [] }],
    ['no payload', 'generate_image', null],
  ])('ignores %s', (_label, tool, data) => {
    expect(generatedImageOf(tool, data)).toBeNull();
  });

  it('a success without a url is stored as a failure, not a broken picture', () => {
    expect(
      generatedImageOf('generate_image', {
        kind: 'generated_image',
        ok: true,
        image: { ...image, url: '' },
        prompt: 'p',
      }),
    ).toMatchObject({ ok: false });
  });

  it('keeps logoMissing on a success, so a reload can say the logo was skipped', () => {
    expect(
      generatedImageOf('generate_image', {
        kind: 'generated_image',
        ok: true,
        image,
        prompt: 'p',
        logoMissing: true,
      }),
    ).toEqual({ prompt: 'p', ok: true, image, logoMissing: true });
  });
});
