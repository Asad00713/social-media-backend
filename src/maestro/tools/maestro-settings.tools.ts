import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import {
  MAESTRO_TONES,
  type MaestroTone,
} from '../../drizzle/schema/users.schema';
import { MAESTRO_MODELS } from '../maestro-models';
import type { BridgeLinkView } from '../bridge/services/bridge.service';
import { handoff } from './settings-tool-helpers';

/**
 * Maestro's own settings.
 *
 *  - Reply style (tone): the caller's own user row — R1 'self' (PATCH
 *    /maestro/tone takes the id from the token).
 *  - Model and web search live in the browser (localStorage), so they are
 *    client actions the app applies: R0.
 *  - Usage: `analytics:view`, as GET /maestro/usage.
 *  - Bridges: the caller's own Telegram / WhatsApp links (R0 'self'), and
 *    disconnecting their own WhatsApp agent: R2, always confirmed, approved
 *    in the web app — a stolen phone must not be able to cut itself loose.
 *  - The workspace's own Anthropic key: status and removal need
 *    `billing:manage` (the service's assertKeyAccess); removing is R2,
 *    always confirmed.
 *
 * R3 — never a tool: entering a key (it would sit in the chat history),
 * linking a bridge, and the "ask before acting" switch (the agent must never
 * turn its own confirmation off).
 */

export interface MaestroSettingsDeps {
  getTone(userId: string): Promise<MaestroTone>;
  setTone(userId: string, tone: MaestroTone): Promise<void>;
  getUsage(workspaceId: string): Promise<unknown>;
  getKeyStatus(
    userId: string,
    workspaceId: string,
  ): Promise<{ hasOwnKey: boolean; setAt?: string | null }>;
  removeKey(
    userId: string,
    workspaceId: string,
  ): Promise<{ hasOwnKey: boolean }>;
  listBridges(userId: string): Promise<BridgeLinkView[]>;
  disconnectWhatsAppAgent(userId: string): Promise<unknown>;
}

export const MAESTRO_SETTINGS_ACTIONS = [
  'get_tone',
  'set_tone',
  'set_model',
  'set_web_search',
  'usage',
  'list_bridges',
  'disconnect_whatsapp_agent',
  'key_status',
  'remove_key',
  // R3: answered with where to go.
  'set_key',
  'link_bridge',
  'ask_before_acting',
] as const;
type MaestroSettingsAction = (typeof MAESTRO_SETTINGS_ACTIONS)[number];

export function maestroSettingsPolicy(
  args: Record<string, unknown>,
): ToolPolicy {
  switch (args.action as MaestroSettingsAction) {
    case 'get_tone':
    case 'list_bridges':
      return { access: 'self', risk: 'R0' };
    case 'set_tone':
      return { access: 'self', risk: 'R1' };
    case 'set_model':
    case 'set_web_search':
    case 'set_key':
    case 'link_bridge':
    case 'ask_before_acting':
      return { access: 'read', risk: 'R0' };
    case 'usage':
      return { access: 'analytics:view', risk: 'R0' };
    case 'key_status':
      return { access: 'billing:manage', risk: 'R0' };
    case 'disconnect_whatsapp_agent':
      return {
        access: 'self',
        risk: 'R2',
        alwaysConfirm: true,
        bridge: 'web-only',
        confirm: () => ({
          summary:
            'Disconnect Maestro from your WhatsApp agent. Its key is wiped, and you can no longer talk to Maestro on WhatsApp until you connect it again.',
          yesLabel: 'Yes, disconnect WhatsApp',
        }),
      };
    case 'remove_key':
      return {
        access: 'billing:manage',
        risk: 'R2',
        alwaysConfirm: true,
        bridge: 'web-only',
        confirm: () => ({
          summary:
            "Remove this workspace's own Anthropic key. Maestro goes back to the plan's AI credits, and the key is deleted from Schedura.",
          yesLabel: 'Yes, remove the key',
        }),
      };
    default:
      return { access: 'billing:manage', risk: 'R2' };
  }
}

export function createMaestroSettingsTools(
  deps: MaestroSettingsDeps,
): AgentToolDefinition[] {
  async function listBridges(ctx: ToolContext) {
    const links = await deps.listBridges(ctx.userId);
    return {
      bridges: links.map((l) => ({
        channel: l.channel,
        transport: l.transport ?? null,
        displayName: l.displayName,
        status: l.whatsappAgent?.status ?? l.status,
        defaultWorkspace:
          l.defaultWorkspaceId === ctx.workspaceId
            ? 'this workspace'
            : 'another workspace',
      })),
    };
  }

  return [
    {
      name: 'maestro_settings',
      description:
        "Maestro's own settings for this user.\n\n" +
        'Actions:\n' +
        '- get_tone / set_tone (tone simple|professional|detailed): how Maestro writes its replies.\n' +
        `- set_model (value ${MAESTRO_MODELS.join('|')}), set_web_search (value true|false): the app applies them for the next messages.\n` +
        '- usage: AI credits used and left this period.\n' +
        '- list_bridges: their Telegram / WhatsApp connections to Maestro. disconnect_whatsapp_agent: shows a card the user approves in the web app.\n' +
        "- key_status, remove_key (owner): the workspace's own Anthropic key. remove_key shows a card.\n" +
        '- set_key, link_bridge, ask_before_acting: Maestro never does these — they return where to send the user. ' +
        'NEVER ask the user to paste an API key in chat.',
      inputSchema: {
        action: z.enum(MAESTRO_SETTINGS_ACTIONS),
        tone: z.enum(MAESTRO_TONES).optional(),
        value: z.union([z.enum(MAESTRO_MODELS), z.boolean()]).optional(),
      },
      policy: maestroSettingsPolicy,
      handler: async (args, ctx) => {
        switch (args.action as MaestroSettingsAction) {
          case 'get_tone':
            return { tone: await deps.getTone(ctx.userId) };
          case 'set_tone': {
            const tone = args.tone as MaestroTone;
            if (!(MAESTRO_TONES as readonly unknown[]).includes(tone)) {
              return {
                updated: false,
                message: `tone is one of: ${MAESTRO_TONES.join(', ')}.`,
              };
            }
            await deps.setTone(ctx.userId, tone);
            return { updated: true, tone };
          }
          case 'set_model': {
            if (!(MAESTRO_MODELS as readonly unknown[]).includes(args.value)) {
              return {
                ok: false,
                message: `value is one of: ${MAESTRO_MODELS.join(', ')}.`,
              };
            }
            return {
              kind: 'client_action' as const,
              action: 'set_maestro_model' as const,
              value: args.value,
            };
          }
          case 'set_web_search':
            if (typeof args.value !== 'boolean') {
              return { ok: false, message: 'value is true or false.' };
            }
            return {
              kind: 'client_action' as const,
              action: 'set_web_search' as const,
              value: args.value,
            };
          case 'usage':
            return { usage: await deps.getUsage(ctx.workspaceId) };
          case 'list_bridges':
            return listBridges(ctx);
          case 'disconnect_whatsapp_agent':
            await deps.disconnectWhatsAppAgent(ctx.userId);
            return { disconnected: true };
          case 'key_status': {
            // The masked hint stays in the app: status only.
            const s = await deps.getKeyStatus(ctx.userId, ctx.workspaceId);
            return { hasOwnKey: s.hasOwnKey, setAt: s.setAt ?? null };
          }
          case 'remove_key': {
            const s = await deps.removeKey(ctx.userId, ctx.workspaceId);
            return { removed: true, hasOwnKey: s.hasOwnKey };
          }
          case 'set_key':
            return handoff(
              'maestro-key',
              'An API key is entered by the user in Maestro settings, never in chat.',
            );
          case 'link_bridge':
            return handoff(
              'maestro-bridges',
              'Telegram and WhatsApp are linked by the user from Maestro settings.',
            );
          case 'ask_before_acting':
            return handoff(
              'maestro-settings',
              'The "ask before acting" switch is changed by the user only.',
            );
          default:
            return {
              message: `Unknown action. Use one of: ${MAESTRO_SETTINGS_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
  ];
}
