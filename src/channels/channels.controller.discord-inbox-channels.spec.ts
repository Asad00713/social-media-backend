import 'reflect-metadata';
import { ForbiddenException, RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { ChannelsController } from './channels.controller';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { REQUIRE_CAPABILITY } from '../workspace-members/require-capability.decorator';

const GUILD_CHANNELS = [{ id: 'c-general', name: 'general', type: 0 }];

interface Harness {
  listDiscordChannels: ChannelsController['listDiscordChannels'];
  updateDiscordInboxChannels: ChannelsController['updateDiscordInboxChannels'];
  channelService: { getChannelById: jest.Mock };
  discordService: {
    listGuildChannels: jest.Mock;
    saveInboxChannels: jest.Mock;
  };
}

function build(row: { platform: string; metadata?: unknown }): Harness {
  const c = Object.create(ChannelsController.prototype) as Harness;
  c.channelService = {
    getChannelById: jest.fn().mockResolvedValue({
      id: 9,
      platformAccountId: 'g1',
      metadata: {},
      ...row,
    }),
  };
  c.discordService = {
    listGuildChannels: jest.fn().mockResolvedValue(GUILD_CHANNELS),
    saveInboxChannels: jest.fn((_row: number, _guild: string, ids: string[]) =>
      Promise.resolve([...new Set(ids)]),
    ),
  };
  return c;
}

describe('ChannelsController Discord inbox channels', () => {
  describe('GET .../discord/:channelId/channels', () => {
    it('returns the saved inbox channel ids beside the channels', async () => {
      const c = build({
        platform: 'discord',
        metadata: { inboxChannelIds: ['c-general'], guildIconUrl: 'x' },
      });
      await expect(c.listDiscordChannels('ws-1', '9')).resolves.toEqual({
        channels: GUILD_CHANNELS,
        inboxChannelIds: ['c-general'],
      });
      expect(c.channelService.getChannelById).toHaveBeenCalledWith(9, 'ws-1');
    });

    it.each([
      ['nothing saved', {}],
      ['a garbage value', { inboxChannelIds: 'c-general' }],
    ])('an empty list when %s', async (_what, metadata) => {
      const c = build({ platform: 'discord', metadata });
      const res = await c.listDiscordChannels('ws-1', '9');
      expect(res.inboxChannelIds).toEqual([]);
    });
  });

  describe('PATCH .../discord/:channelId/inbox-channels', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- read for its metadata only
    const handler = ChannelsController.prototype.updateDiscordInboxChannels;

    it('is a PATCH on the inbox-channels path, for channels:manage', () => {
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
        'workspaces/:workspaceId/discord/:channelId/inbox-channels',
      );
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
        RequestMethod.PATCH,
      );
      expect(Reflect.getMetadata(REQUIRE_CAPABILITY, handler)).toBe(
        'channels:manage',
      );
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
        JwtAuthGuard,
        WorkspaceRoleGuard,
      ]);
    });

    it('saves the ids for the row and its server, and returns them', async () => {
      const c = build({ platform: 'discord' });
      await expect(
        c.updateDiscordInboxChannels('ws-1', '9', {
          channelIds: ['c-general', 'c-general'],
        }),
      ).resolves.toEqual({ channelIds: ['c-general'] });
      expect(c.channelService.getChannelById).toHaveBeenCalledWith(9, 'ws-1');
      expect(c.discordService.saveInboxChannels).toHaveBeenCalledWith(9, 'g1', [
        'c-general',
        'c-general',
      ]);
    });

    it('a channel that is not Discord is refused and nothing is saved', async () => {
      const c = build({ platform: 'slack' });
      await expect(
        c.updateDiscordInboxChannels('ws-1', '9', { channelIds: [] }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(c.discordService.saveInboxChannels).not.toHaveBeenCalled();
    });
  });
});
