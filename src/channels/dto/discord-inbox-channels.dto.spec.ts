import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  DISCORD_INBOX_CHANNELS_MAX,
  UpdateDiscordInboxChannelsDto,
} from './discord-inbox-channels.dto';

// The app's ValidationPipe: whitelist + forbidNonWhitelisted (+ transform).
const errorsFor = (body: unknown) =>
  validateSync(plainToInstance(UpdateDiscordInboxChannelsDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

describe('UpdateDiscordInboxChannelsDto', () => {
  it.each([
    ['a list of ids', { channelIds: ['111', '222'] }],
    ['an empty list (clears the choice)', { channelIds: [] }],
    [
      'the most a server can hold',
      {
        channelIds: Array.from({ length: DISCORD_INBOX_CHANNELS_MAX }, (_, i) =>
          String(i),
        ),
      },
    ],
  ])('accepts %s', (_what, body) => {
    expect(errorsFor(body)).toEqual([]);
  });

  it.each([
    ['a missing list', {}],
    ['a string', { channelIds: '111' }],
    ['an object', { channelIds: { a: '111' } }],
    ['a number in the list', { channelIds: ['111', 222] }],
    [
      'more than a server can hold',
      {
        channelIds: Array.from(
          { length: DISCORD_INBOX_CHANNELS_MAX + 1 },
          (_, i) => String(i),
        ),
      },
    ],
    ['an unknown key', { channelIds: [], guildId: 'g2' }],
  ])('refuses %s', (_what, body) => {
    expect(errorsFor(body).length).toBeGreaterThan(0);
  });
});
