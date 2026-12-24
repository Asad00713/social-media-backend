import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import type { ChannelService } from '../../channels/services/channel.service';
import type { ChannelDisconnectService } from '../../channels/services/channel-disconnect.service';
import type { CalendarPushSyncService } from '../../calendar-sync/services/calendar-push-sync.service';
import {
  INTEGRATION_PLATFORMS,
  type SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import { handoff, str } from './settings-tool-helpers';

/**
 * The workspace's integrations: cloud storage (Google Drive, Google Photos,
 * OneDrive, Dropbox) and external calendars (Google, Outlook). They are rows
 * in the channels table, which `list_channels` deliberately leaves out.
 *
 * Mirrors the REST routes: the list is what any member sees; a calendar
 * re-sync is `channels:manage` behind the `calendar:sync` plan feature (the
 * backfill route); a disconnect is `channels:connect` and, for an
 * integration, removes it at once with no undo — R2, always confirmed,
 * approved in the web app.
 *
 * Connecting is OAuth in the user's browser (R3): the tool only returns
 * where the Connect button is.
 */

export interface IntegrationsDeps {
  channels: Pick<ChannelService, 'getWorkspaceChannels'>;
  disconnects: Pick<ChannelDisconnectService, 'disconnect'>;
  calendars: Pick<
    CalendarPushSyncService,
    'assertWorkspaceAccess' | 'backfillWorkspace'
  >;
}

const CALENDAR_PLATFORMS = new Set<string>([
  'google_calendar',
  'outlook_calendar',
]);

const LABEL: Record<string, string> = {
  google_drive: 'Google Drive',
  google_photos: 'Google Photos',
  onedrive: 'OneDrive',
  dropbox: 'Dropbox',
  google_calendar: 'Google Calendar',
  outlook_calendar: 'Outlook Calendar',
};

export const INTEGRATION_ACTIONS = [
  'list',
  'connect',
  'resync_calendars',
  'disconnect',
] as const;
type IntegrationAction = (typeof INTEGRATION_ACTIONS)[number];

function isIntegration(platform: string): boolean {
  return (INTEGRATION_PLATFORMS as readonly string[]).includes(platform);
}

type ChannelRow = Awaited<
  ReturnType<ChannelService['getWorkspaceChannels']>
>[number];

async function listIntegrations(
  deps: IntegrationsDeps,
  ctx: ToolContext,
): Promise<ChannelRow[]> {
  const rows = await deps.channels.getWorkspaceChannels(ctx.workspaceId);
  return rows.filter((r) => isIntegration(r.platform));
}

async function findIntegration(
  deps: IntegrationsDeps,
  ctx: ToolContext,
  id: unknown,
): Promise<ChannelRow> {
  const wanted = Number(id);
  const row = (await listIntegrations(deps, ctx)).find((r) => r.id === wanted);
  if (!row) {
    // A social channel is not an integration: its disconnect is channel_manage.
    throw new Error(
      'No integration with that id in this workspace. Call integrations list first.',
    );
  }
  return row;
}

function label(r: ChannelRow): string {
  const name = r.accountName || r.username;
  return `${LABEL[r.platform] ?? r.platform}${name ? ` (${name})` : ''}`;
}

export function integrationsPolicy(
  deps: IntegrationsDeps,
): (args: Record<string, unknown>) => ToolPolicy {
  return (args) => {
    switch (args.action as IntegrationAction) {
      case 'list':
      case 'connect':
        return { access: 'read', risk: 'R0' };
      case 'resync_calendars':
        return {
          access: 'channels:manage',
          risk: 'R1',
          features: [{ plan: 'calendar:sync' }],
        };
      case 'disconnect':
        return {
          access: 'channels:connect',
          risk: 'R2',
          alwaysConfirm: true,
          bridge: 'web-only',
          confirmAsync: async (a, ctx) => {
            const row = await findIntegration(deps, ctx, a.integrationId);
            const what = CALENDAR_PLATFORMS.has(row.platform)
              ? 'Scheduled posts stop appearing in that calendar.'
              : 'Files can no longer be picked from it in the composer or the library.';
            return {
              summary: `Disconnect ${label(row)} from this workspace. It is removed at once and cannot be undone; connect it again to use it. ${what}`,
              yesLabel: 'Yes, disconnect it',
            };
          },
        };
      default:
        return { access: 'channels:connect', risk: 'R2' };
    }
  };
}

export function createIntegrationsTools(
  deps: IntegrationsDeps,
): AgentToolDefinition[] {
  return [
    {
      name: 'integrations',
      description:
        "This workspace's integrations: Google Drive, Google Photos, OneDrive, Dropbox (files) and Google / Outlook Calendar.\n" +
        'Actions: list; connect (platform) — returns where the Connect button is, the user connects in their browser; ' +
        'resync_calendars — push every scheduled post to the connected calendars again; ' +
        'disconnect (integrationId from list) — shows a card the user approves in the web app. ' +
        'Social channels are not integrations (use list_channels).',
      inputSchema: {
        action: z.enum(INTEGRATION_ACTIONS),
        platform: z
          .enum(
            INTEGRATION_PLATFORMS as [
              SupportedPlatform,
              ...SupportedPlatform[],
            ],
          )
          .optional(),
        integrationId: z.number().int().optional(),
      },
      policy: integrationsPolicy(deps),
      handler: async (args, ctx) => {
        switch (args.action as IntegrationAction) {
          case 'list': {
            const rows = await listIntegrations(deps, ctx);
            return {
              integrations: rows.map((r) => ({
                integrationId: r.id,
                platform: r.platform,
                app: LABEL[r.platform] ?? r.platform,
                account: r.accountName || r.username || null,
                status: r.connectionStatus,
              })),
            };
          }
          case 'connect': {
            const platform = str(args.platform);
            return handoff(
              CALENDAR_PLATFORMS.has(platform)
                ? 'settings-calendar'
                : 'settings-integrations',
              `${LABEL[platform] ?? 'The app'} is connected by the user signing in to it in their browser.`,
            );
          }
          case 'resync_calendars': {
            await deps.calendars.assertWorkspaceAccess(
              ctx.workspaceId,
              ctx.userId,
            );
            // Detached, as the REST route: the per-post provider loop is long.
            void deps.calendars
              .backfillWorkspace(ctx.workspaceId)
              .catch(() => undefined);
            return {
              started: true,
              message:
                'Scheduled posts are being pushed to the connected calendars.',
            };
          }
          case 'disconnect': {
            // Re-checked after approval: only an integration of this workspace.
            const row = await findIntegration(deps, ctx, args.integrationId);
            await deps.disconnects.disconnect(
              ctx.workspaceId,
              row.id,
              ctx.userId,
              {
                deleteHistory: false,
              },
            );
            return { disconnected: true, integration: label(row) };
          }
          default:
            return {
              message: `Unknown action. Use one of: ${INTEGRATION_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
  ];
}
