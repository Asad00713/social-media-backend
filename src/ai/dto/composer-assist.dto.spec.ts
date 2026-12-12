import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ComposerFitChannelsDto,
  ComposerWriteDto,
} from './composer-assist.dto';

function channel(over: Record<string, unknown> = {}) {
  return { key: 'c1', platform: 'instagram', ...over };
}

async function errorsOf(body: Record<string, unknown>): Promise<string[]> {
  const errors = await validate(plainToInstance(ComposerWriteDto, body), {
    whitelist: true,
  });
  const flat = (es: typeof errors): string[] =>
    es.flatMap((e) => [
      ...Object.values(e.constraints ?? {}),
      ...flat(e.children ?? []),
    ]);
  return flat(errors);
}

describe('ComposerWriteDto', () => {
  it('accepts the contract body', async () => {
    expect(
      await errorsOf({
        instruction: 'Post about our spring menu',
        draft: '',
        channels: [
          channel({ surface: 'reel', maxChars: 2200 }),
          channel({
            key: 'c2',
            platform: 'linkedin',
            accountKind: 'organization',
          }),
          channel({ key: 'c3', platform: 'mastodon', maxChars: 100_000 }),
        ],
        improve: 'off',
      }),
    ).toEqual([]);
  });

  it('rejects Google Business with a message that says why', async () => {
    const errors = await errorsOf({
      instruction: 'x',
      channels: [channel({ platform: 'google_business' })],
    });
    expect(errors.join(' ')).toMatch(/Google Business/);
  });

  it.each([
    ['an empty instruction', { instruction: '' }],
    ['a blank instruction', { instruction: '   ' }],
    ['an instruction over 2000', { instruction: 'a'.repeat(2001) }],
    ['a draft over 5000', { draft: 'a'.repeat(5001) }],
    ['no channels', { channels: [] }],
    [
      '13 channels',
      {
        channels: Array.from({ length: 13 }, (_, i) =>
          channel({ key: `k${i}` }),
        ),
      },
    ],
    ['a key over 64', { channels: [channel({ key: 'k'.repeat(65) })] }],
    ['an empty key', { channels: [channel({ key: '' })] }],
    ['a repeated key', { channels: [channel(), channel()] }],
    ['an unknown surface', { channels: [channel({ surface: 'banner' })] }],
    [
      'an unknown account kind',
      { channels: [channel({ accountKind: 'bot' })] },
    ],
    ['maxChars 0', { channels: [channel({ maxChars: 0 })] }],
    ['maxChars over 100000', { channels: [channel({ maxChars: 100_001 })] }],
    ['an unknown improve mode', { improve: 'always' }],
  ])('rejects %s', async (_name, over) => {
    const body = {
      instruction: 'Post about our menu',
      channels: [channel()],
      ...over,
    };
    expect((await errorsOf(body)).length).toBeGreaterThan(0);
  });
});

describe('ComposerFitChannelsDto', () => {
  it("takes Facebook's real limit (63,206), which the old 10,000 cap refused", async () => {
    const dto = plainToInstance(ComposerFitChannelsDto, {
      caption: 'A caption long enough',
      channels: [{ platform: 'facebook', maxChars: 63_206 }],
    });
    expect(await validate(dto)).toEqual([]);
  });
});
