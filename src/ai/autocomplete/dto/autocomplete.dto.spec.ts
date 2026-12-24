import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  AUTOCOMPLETE_AFTER_MAX,
  AUTOCOMPLETE_TEXT_MAX,
  AutocompleteDto,
} from './autocomplete.dto';

const WS = '22222222-2222-4222-8222-222222222222';

async function errorsFor(body: Record<string, unknown>): Promise<string[]> {
  const errors = await validate(plainToInstance(AutocompleteDto, body));
  return errors.map((e) => e.property);
}

describe('AutocompleteDto', () => {
  it('accepts each surface with its optional fields', async () => {
    expect(
      await errorsFor({ workspaceId: WS, surface: 'maestro', text: 'abc' }),
    ).toEqual([]);
    expect(
      await errorsFor({
        workspaceId: WS,
        surface: 'composer',
        text: 'abc',
        after: ' tail',
        platform: 'google_business',
      }),
    ).toEqual([]);
    expect(
      await errorsFor({
        workspaceId: WS,
        surface: 'inbox',
        text: 'abc',
        conversationId: '33333333-3333-4333-8333-333333333333',
      }),
    ).toEqual([]);
  });

  it(`takes at most ${AUTOCOMPLETE_TEXT_MAX} characters before the cursor`, async () => {
    const base = { workspaceId: WS, surface: 'maestro' };
    expect(
      await errorsFor({ ...base, text: 'a'.repeat(AUTOCOMPLETE_TEXT_MAX) }),
    ).toEqual([]);
    expect(
      await errorsFor({ ...base, text: 'a'.repeat(AUTOCOMPLETE_TEXT_MAX + 1) }),
    ).toEqual(['text']);
  });

  it(`takes at most ${AUTOCOMPLETE_AFTER_MAX} characters after the cursor`, async () => {
    const base = { workspaceId: WS, surface: 'maestro', text: 'abc' };
    expect(
      await errorsFor({ ...base, after: 'a'.repeat(AUTOCOMPLETE_AFTER_MAX) }),
    ).toEqual([]);
    expect(
      await errorsFor({
        ...base,
        after: 'a'.repeat(AUTOCOMPLETE_AFTER_MAX + 1),
      }),
    ).toEqual(['after']);
  });

  it.each([
    ['workspaceId', 'not-a-uuid'],
    ['surface', 'email'],
    ['text', 42],
    ['platform', 'Threads!'],
    ['conversationId', 'abc'],
  ])('rejects an invalid %s', async (key, value) => {
    expect(
      await errorsFor({
        workspaceId: WS,
        surface: 'composer',
        text: 'abc',
        [key]: value,
      }),
    ).toContain(key);
  });
});
