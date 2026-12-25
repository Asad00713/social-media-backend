import {
  generatedImagePickNote,
  generatedImagePicksIn,
  generatedImagesHistoryNote,
  generatedImagesOf,
  withGeneratedImagePicks,
} from './generated-image-picks';

const img = (n: number) => ({
  url: `https://media.example.com/ai-${n}.png`,
  width: 1024,
  height: 1024,
  libraryItemId: `lib-${n}`,
  model: 'flux',
  aspect: 'square',
});

const metadata = {
  maestroGeneratedImages: [
    { prompt: 'a cat', ok: true, image: img(1), selectable: true },
    { prompt: 'broken', ok: false, message: 'busy' },
  ],
  maestroGeneratedImageBatches: [
    {
      selectable: true,
      items: [
        { index: 0, prompt: 'sale A', ok: true, image: img(2) },
        { index: 1, prompt: 'sale B', ok: false, message: 'busy' },
        { index: 2, prompt: 'sale C', ok: true, image: img(3) },
      ],
    },
  ],
};

describe('generatedImagesOf', () => {
  it('lists every made picture, singles then batches, failures left out', () => {
    expect(generatedImagesOf(metadata)).toEqual([
      { libraryItemId: 'lib-1', url: img(1).url, prompt: 'a cat' },
      { libraryItemId: 'lib-2', url: img(2).url, prompt: 'sale A' },
      { libraryItemId: 'lib-3', url: img(3).url, prompt: 'sale C' },
    ]);
  });

  it('is empty for rows without pictures or with bad data', () => {
    expect(generatedImagesOf(null)).toEqual([]);
    expect(generatedImagesOf({ maestroGeneratedImages: 'x' })).toEqual([]);
    expect(
      generatedImagesOf({
        maestroGeneratedImages: [{ ok: true, image: { url: 'u' } }],
      }),
    ).toEqual([]);
  });
});

describe('a pick follow-up', () => {
  const known = generatedImagesOf(metadata);

  it('the FE selection message (URL list) resolves to the libraryItemId', () => {
    const text = `Use this image in a post:\n1. ${img(3).url}`;
    expect(generatedImagePicksIn(text, known)).toEqual([known[2]]);
    const out = withGeneratedImagePicks(text, known);
    expect(out.startsWith(text)).toBe(true);
    expect(out).toContain('libraryItemId lib-3 ("sale C")');
    expect(out).not.toContain('lib-2');
  });

  it('a message naming the libraryItemId resolves too', () => {
    expect(generatedImagePicksIn('Use lib-2 please', known)).toEqual([
      known[1],
    ]);
  });

  it('several picks keep the order the message gives, each once', () => {
    const text = `Use these:\n1. ${img(3).url}\n2. ${img(1).url}\n3. ${img(3).url}`;
    expect(
      generatedImagePicksIn(text, known).map((p) => p.libraryItemId),
    ).toEqual(['lib-3', 'lib-1']);
  });

  it('an ordinary message, or a stock URL, is left as it is', () => {
    expect(withGeneratedImagePicks('make it bluer', known)).toBe(
      'make it bluer',
    );
    const stock = 'Use this image in a post:\n1. https://images.unsplash.com/x';
    expect(withGeneratedImagePicks(stock, known)).toBe(stock);
    expect(withGeneratedImagePicks(`x ${img(1).url}`, [])).toBe(
      `x ${img(1).url}`,
    );
  });

  it('the note tells the model to use the id, not to make another', () => {
    const note = generatedImagePickNote([known[0]]);
    expect(note).toMatch(/picked this picture you made/);
    expect(note).toMatch(/compose_post media \[\{ libraryItemId \}\]/);
    expect(note).toMatch(/do not make or search for another/);
  });

  it('the history note lists the pictures in the order shown', () => {
    const note = generatedImagesHistoryNote(known);
    expect(note).toContain(
      '1. libraryItemId lib-1 ("a cat"); 2. libraryItemId lib-2 ("sale A"); 3. libraryItemId lib-3 ("sale C")',
    );
    expect(note).not.toContain('https://');
  });
});
