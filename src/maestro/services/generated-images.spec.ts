import { generatedImageBatchOf, generatedImageOf } from './generated-images';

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

describe('generatedImageBatchOf', () => {
  it('keeps every item field by field, failures included', () => {
    expect(
      generatedImageBatchOf('generate_images', {
        kind: 'generated_images',
        ok: true,
        items: [
          { index: 0, prompt: 'a', ok: true, image: { ...image, hidden: 'X' } },
          { index: 1, prompt: 'b', ok: false, message: 'busy' },
          { index: 2, prompt: 'c', ok: true, image, logoMissing: true },
        ],
      }),
    ).toEqual({
      items: [
        { index: 0, prompt: 'a', ok: true, image },
        { index: 1, prompt: 'b', ok: false, message: 'busy' },
        { index: 2, prompt: 'c', ok: true, image, logoMissing: true },
      ],
    });
  });

  it.each([
    [
      'a refused batch',
      'generate_images',
      { kind: 'generated_images', ok: false, message: 'x', items: [] },
    ],
    [
      'another tool',
      'generate_image',
      { kind: 'generated_images', ok: true, items: [] },
    ],
    [
      'an empty batch',
      'generate_images',
      { kind: 'generated_images', ok: true, items: [] },
    ],
  ])('stores nothing for %s', (_l, tool, data) => {
    expect(generatedImageBatchOf(tool, data)).toBeNull();
  });
});

describe('selectable survives storage', () => {
  it('a single image keeps selectable:true, and only a literal true', () => {
    const base = {
      kind: 'generated_image',
      ok: true,
      image,
      prompt: 'a poster',
    };
    expect(
      generatedImageOf('generate_image', { ...base, selectable: true }),
    ).toEqual({ prompt: 'a poster', ok: true, image, selectable: true });
    expect(
      generatedImageOf('generate_image', { ...base, selectable: 'yes' }),
    ).not.toHaveProperty('selectable');
    expect(generatedImageOf('generate_image', base)).not.toHaveProperty(
      'selectable',
    );
  });

  it('a batch keeps selectable:true at its top level', () => {
    const batch = {
      kind: 'generated_images',
      ok: true,
      items: [{ index: 0, prompt: 'a', ok: true, image }],
    };
    expect(
      generatedImageBatchOf('generate_images', { ...batch, selectable: true }),
    ).toEqual({
      items: [{ index: 0, prompt: 'a', ok: true, image }],
      selectable: true,
    });
    expect(generatedImageBatchOf('generate_images', batch)).toEqual({
      items: [{ index: 0, prompt: 'a', ok: true, image }],
    });
  });
});
