import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';

/**
 * The places the agent may send the user.
 *
 * Names, never URLs. The backend does not own frontend routing — the client
 * holds the route table and turns a name into a path, exactly as it already
 * does for entity references. A model that writes its own links writes broken
 * ones, and a path list in a prompt goes stale the first time a route moves.
 *
 * This list must stay in step with `destinations.ts` on the frontend. A name
 * that file does not know is ignored there rather than guessed at, so the
 * failure mode of drift is "nothing happens", not "user lands somewhere
 * wrong".
 */
export const NAVIGATION_DESTINATIONS = [
  'home',
  'planner',
  'inbox',
  'insights',
  'campaigns',
  'campaigns-new',
  'library',
  'compose',
  'drafts',
  'channels',
  'connect-channel',
  'settings-profile',
  'settings-preferences',
  'settings-notifications',
  'settings-general',
  'settings-team',
  'settings-billing',
  'settings-plans',
  'settings-calendar',
  'settings-tags',
  'settings-saved-replies',
  // Parity phase 5: the pages Maestro hands the user to for what it never
  // does itself (R3), and the settings pages that were missing. Frontend
  // routes (destinations.ts, Phase 7):
  //   settings-security        /settings/security
  //   settings-change-email    /settings/profile?email=…
  //   settings-delete-account  /settings/profile?delete=…
  //   settings-leave-workspace /settings/profile?leave=…
  //   settings-brand-voice     /settings/brand-voice
  //   settings-integrations    /settings/integrations
  //   settings-billing-details /settings/billing?edit=billing-details
  //   settings-cancel-plan     /settings/billing?cancel=plan
  //   workspaces               /workspaces (create, delete, transfer)
  //   workspace-delete         /workspaces?delete=<workspace>
  //   approvals                /approvals
  //   maestro-settings         Maestro panel → Settings
  //   maestro-key              Maestro panel → Settings → own Anthropic key
  //   maestro-bridges          Maestro panel → Settings → Telegram / WhatsApp
  //   whats-new                the What's new sheet
  //   system-status            /status
  'settings-security',
  'settings-change-email',
  'settings-delete-account',
  'settings-leave-workspace',
  'settings-brand-voice',
  'settings-integrations',
  'settings-billing-details',
  'settings-cancel-plan',
  'workspaces',
  'workspace-delete',
  'approvals',
  'maestro-settings',
  'maestro-key',
  'maestro-bridges',
  'whats-new',
  'system-status',
] as const;

export type NavigationDestination = (typeof NAVIGATION_DESTINATIONS)[number];

/** What each destination is for, so the model picks by intent, not by name. */
const DESTINATION_HELP = [
  'home — the dashboard overview',
  'planner — the calendar and scheduled posts',
  'inbox — comments and DMs',
  'insights — analytics and performance',
  'campaigns — the campaign list',
  'campaigns-new — start a new campaign',
  'library — media, templates, snippets, tag groups',
  'compose — write a new post',
  'drafts — saved drafts',
  'channels — connected social accounts',
  'connect-channel — connect a new social account',
  'settings-profile — THEIR OWN name and avatar/profile picture (password is in settings-security)',
  'settings-preferences — personal app preferences',
  'settings-notifications — what they get notified about',
  'settings-general — workspace name, timezone, defaults',
  'settings-team — members and invitations',
  'settings-billing — payment method, invoices, current plan',
  'settings-plans — compare plans and upgrade (the upgrade and checkout dialog)',
  'settings-calendar — calendar connections (Google/Outlook)',
  'settings-tags — hashtag groups',
  'settings-saved-replies — canned inbox replies',
  'settings-security — password, two-step sign-in, sign-in methods, signed-in devices',
  'settings-change-email — change the email they sign in with',
  'settings-delete-account — permanently delete their own account',
  'settings-leave-workspace — leave this workspace',
  'settings-brand-voice — how AI captions should sound',
  'settings-integrations — Google Drive, OneDrive, Dropbox, Google Photos, Canva',
  'settings-billing-details — the name, address and tax ID on invoices',
  'settings-cancel-plan — cancel the paid plan',
  'workspaces — all their workspaces: create, delete, transfer ownership',
  'workspace-delete — permanently delete this workspace',
  'approvals — drafts waiting for approval',
  'maestro-settings — Maestro reply style, model, web search, "ask before acting"',
  'maestro-key — use their own Anthropic API key for Maestro',
  'maestro-bridges — talk to Maestro on Telegram or WhatsApp',
  'whats-new — what changed in Schedura lately',
  'system-status — whether Schedura and the platforms are up',
].join('\n  ');

export function createNavigateTools(): AgentToolDefinition[] {
  return [
    {
      name: 'navigate_to',
      description: `Take the user to a page in Schedura. The app moves there immediately, so call this INSTEAD of describing where to click — "go to Settings, then Profile" is a worse answer than simply opening it.

Use it when they ask where something is, how to do something that lives on a specific screen, or to be taken somewhere ("where do I change my profile picture", "open my drafts", "take me to billing").

Do NOT use it to show one specific post, campaign, channel or conversation — those are entity references: cite them with [[ref:<id>]] and the user gets a link they can click. This tool is for PAGES.

Do NOT navigate away mid-task. If they are composing a post or filling something in, answer in words instead — moving the page would lose what they were doing.

After calling it, say in one short line what you opened and what to do there. Destinations:
  ${DESTINATION_HELP}`,
      inputSchema: {
        destination: z
          .enum(NAVIGATION_DESTINATIONS)
          .describe('Which page to open.'),
        reason: z
          .string()
          .optional()
          .describe(
            'A few words on why, shown to the user, e.g. "to change your profile picture".',
          ),
      },
      handler: async (args) => {
        const destination = String(args.destination ?? '');
        // The enum is enforced by the schema, but a model can still send an
        // unlisted string when a provider skips validation. Refusing here
        // keeps a bad name from reaching the client as a real instruction.
        if (
          !(NAVIGATION_DESTINATIONS as readonly string[]).includes(destination)
        ) {
          return {
            kind: 'navigate' as const,
            ok: false,
            error: `Unknown destination "${destination}". Pick one of: ${NAVIGATION_DESTINATIONS.join(', ')}.`,
          };
        }

        const reason =
          typeof args.reason === 'string' ? args.reason.slice(0, 120) : '';

        return {
          kind: 'navigate' as const,
          ok: true,
          destination,
          ...(reason ? { reason } : {}),
        };
      },
    },
  ];
}
