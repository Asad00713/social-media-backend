import { z } from 'zod';
import { CONNECT_LINK_NETWORKS } from '../../channels/connect-links/lib/connect-link-rules';
import type { ConnectLinkDto } from '../../channels/connect-links/dto/connect-link.dto';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ConfirmText, ToolPolicy } from './tool-policy';
import { strArg } from './post-collab.shared';
import { platformName, type ConnectLinkDeps } from './channel-admin.shared';

/**
 * Every connect-link route needs channels:connect, the list included (the
 * REST controller is gated as a whole), so the list does too.
 */
const LIST: ToolPolicy = { access: 'channels:connect', risk: 'R0' };

/** Loose on purpose: IsEmail on the DTO is the real check, after the card. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Said instead of a URL: Maestro never hands out the link itself. */
export const LINK_NOT_SHOWN =
  'The link itself is not shown here. It was emailed; anyone with access can copy it from Channels > Ask someone to connect.';

type Action = 'list' | 'send' | 'resend' | 'revoke';

function networksArg(args: Record<string, unknown>): string[] {
  const raw = args.networks;
  const list = Array.isArray(raw)
    ? [
        ...new Set(
          raw.filter((v): v is string => typeof v === 'string').map((v) => v),
        ),
      ]
    : [];
  if (list.length === 0) {
    throw new Error(
      `Say which networks the link offers: ${CONNECT_LINK_NETWORKS.join(', ')}.`,
    );
  }
  const bad = list.filter(
    (n) => !(CONNECT_LINK_NETWORKS as readonly string[]).includes(n),
  );
  if (bad.length > 0) {
    throw new Error(
      `A connect link cannot offer ${bad.join(', ')}. It can offer: ${CONNECT_LINK_NETWORKS.join(', ')}.`,
    );
  }
  return list;
}

function emailArg(args: Record<string, unknown>): string {
  const email = strArg(args, 'email');
  if (!email) {
    throw new Error(
      'Maestro sends connect links by email only: give the email address. To copy a link instead, open Channels > Ask someone to connect.',
    );
  }
  if (email.length > 320 || !EMAIL.test(email)) {
    throw new Error(`"${email}" is not an email address.`);
  }
  return email;
}

function networkList(networks: string[]): string {
  return networks.map(platformName).join(', ');
}

/** A link as the model sees it: status and who connected — never the URL. */
function linkView(l: ConnectLinkDto) {
  return {
    id: l.id,
    email: l.email,
    networks: l.networks,
    status: l.status,
    expiresAt: l.expiresAt,
    lastSentAt: l.lastSentAt,
    createdBy: l.createdBy.name,
    connected: l.connected.map((c) => ({
      platform: c.platform,
      account: c.accountName,
    })),
  };
}

/** An OPEN link of this workspace, or a refusal before any card. */
async function openLink(
  d: ConnectLinkDeps,
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ConnectLinkDto> {
  const id = strArg(args, 'linkId');
  if (!id) throw new Error('Give the connect link id (linkId) from list.');
  const link = (await d.connectLinks.list(ctx.workspaceId)).find(
    (l) => l.id === id,
  );
  if (!link) {
    throw new Error(
      'No open connect link with that id in this workspace (it may have expired or been cancelled).',
    );
  }
  return link;
}

/** `connect_link`: ask someone outside the team to connect their accounts. */
export function createConnectLinkTools(
  d: ConnectLinkDeps,
): AgentToolDefinition[] {
  /** Email leaves the app, and a revoke cannot be undone: always a card. */
  const outward = (
    confirm: (
      a: Record<string, unknown>,
      c: ToolContext,
    ) => Promise<ConfirmText>,
  ): ToolPolicy => ({
    access: 'channels:connect',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    confirm,
  });

  const POLICIES: Record<Action, ToolPolicy> = {
    list: LIST,
    send: outward((args) => {
      const email = emailArg(args);
      const networks = networksArg(args);
      return Promise.resolve({
        summary: `Email a connect link to ${email}? With it they can connect their ${networkList(networks)} account(s) to this workspace for the next 7 days, without joining the team.`,
        yesLabel: 'Yes, send link',
      });
    }),
    resend: outward(async (args, ctx) => {
      const link = await openLink(d, ctx, args);
      if (!link.email) {
        throw new Error(
          'This link has no email address to send to. Copy it from Channels > Ask someone to connect.',
        );
      }
      return {
        summary: `Email the connect link for ${networkList(link.networks)} to ${link.email} again? It still expires on ${link.expiresAt.slice(0, 10)}.`,
        yesLabel: 'Yes, resend',
      };
    }),
    revoke: outward(async (args, ctx) => {
      const link = await openLink(d, ctx, args);
      return {
        summary: `Cancel the connect link${link.email ? ` sent to ${link.email}` : ''} for ${networkList(link.networks)}? It stops working at once. Accounts already connected through it stay.`,
        yesLabel: 'Yes, cancel link',
      };
    }),
  };

  return [
    {
      name: 'connect_link',
      description:
        "Connect links let someone outside the team (a client) connect their own social accounts to this workspace. 'list' shows the open links: who they were sent to, their networks, expiry, and which accounts were connected through them. 'send' emails a new link to an address for the given networks. 'resend' emails an open link again. 'revoke' cancels one. send, resend and revoke always ask the user to confirm in the web app. The link URL is never shown in chat: it goes by email only.",
      inputSchema: {
        action: z.enum(['list', 'send', 'resend', 'revoke']),
        email: z
          .string()
          .max(320)
          .optional()
          .describe('send only: who receives the link.'),
        networks: z
          .array(z.enum(CONNECT_LINK_NETWORKS as [string, ...string[]]))
          .min(1)
          .max(8)
          .optional()
          .describe('send only: the networks the link offers.'),
        linkId: z
          .string()
          .optional()
          .describe('resend / revoke: the link id from list.'),
      },
      policy: (args) =>
        Object.hasOwn(POLICIES, String(args.action))
          ? POLICIES[args.action as Action]
          : POLICIES.revoke,
      handler: async (args, ctx) => {
        const action = args.action as Action;
        const { workspaceId, userId } = ctx;
        switch (action) {
          case 'list': {
            const links = await d.connectLinks.list(workspaceId);
            return {
              kind: 'connect_link' as const,
              ok: true,
              action,
              links: links.map(linkView),
            };
          }
          case 'send': {
            // The created link's URL is dropped here: it reached the
            // recipient by email, and a chat transcript is no place for it.
            const { link } = await d.connectLinks.create(workspaceId, userId, {
              email: emailArg(args),
              networks: networksArg(args),
              send: true,
            });
            return {
              kind: 'connect_link' as const,
              ok: true,
              action,
              emailed: true,
              link: linkView(link),
              note: LINK_NOT_SHOWN,
            };
          }
          case 'resend':
          case 'revoke': {
            const id = (await openLink(d, ctx, args)).id;
            const { link } =
              action === 'resend'
                ? await d.connectLinks.resend(workspaceId, id)
                : await d.connectLinks.revoke(workspaceId, id);
            return {
              kind: 'connect_link' as const,
              ok: true,
              action,
              ...(action === 'resend' ? { emailed: true } : {}),
              link: linkView(link),
            };
          }
          default:
            throw new Error(`Unknown action "${String(action)}".`);
        }
      },
    },
  ];
}
