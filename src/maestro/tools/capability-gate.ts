import { Logger, NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { WorkspaceAccessService } from '../../workspace-members/workspace-access.service';
import { confirmCard, isConfirmCard, type ConfirmCard } from './confirm';
import {
  CARD_RAISED_AT,
  READ,
  READ_EXTERNAL,
  policyFor,
  type ToolDefinitionPolicy,
  type ToolPolicy,
} from './tool-policy';
import type { ToolFeatureChecker } from './tool-features.types';
import { TOOL_FEATURES } from './tool-features.map';

/** Any member may run it; it acts only on the caller's own account. */
const SELF: ToolPolicy = { access: 'self', risk: 'R0' };

/** A reversible in-app write to the library (owner: no card for these). */
const LIBRARY_WRITE: ToolPolicy = { access: 'posts:draft', risk: 'R1' };

/** A message that leaves the app. A typed "yes" on a bridge may release it. */
const SEND_MESSAGE: ToolPolicy = {
  access: 'inbox:reply',
  risk: 'R2',
  bridge: 'typed-yes',
};

/** Deleting a sent message cannot be undone: always a card, web only. */
const DELETE_MESSAGE: ToolPolicy = {
  access: 'inbox:reply',
  risk: 'R2',
  alwaysConfirm: true,
  bridge: 'web-only',
};

/** A new channel in someone's Discord/Slack server: visible to all of it. */
const CREATE_CHANNEL: ToolPolicy = {
  access: 'channels:manage',
  risk: 'R2',
  bridge: 'web-only',
};

/**
 * How every Maestro tool that does not declare an inline `policy` is
 * governed. See tool-policy.ts for the tiers.
 *
 * Deny by default: a tool with neither an inline policy nor an entry here is
 * refused when called, and capability-gate.spec fails on it. Keep this in
 * step with the tool set — the spec also fails on an entry whose tool no
 * longer exists.
 */
export const TOOL_POLICY: Record<string, ToolDefinitionPolicy> = {
  // user / workspace
  get_user_profile: SELF,
  get_workspace_info: READ,
  // posts
  list_posts: READ,
  get_post: READ,
  publish_post: { access: 'posts:publish', risk: 'R2', bridge: 'typed-yes' },
  // planner
  list_scheduled: READ,
  get_schedule_summary: READ,
  // campaigns (read-only today)
  list_campaigns: READ,
  get_campaign: READ,
  // library
  search_library: READ,
  get_library_item: READ,
  create_template: LIBRARY_WRITE,
  create_snippet: LIBRARY_WRITE,
  save_link: LIBRARY_WRITE,
  // channels. connect_channel only offers the user a button; the connection
  // itself is made by the user's own call to a channels:connect route.
  list_channels: READ,
  get_channel_stats: READ,
  connect_channel: READ,
  // inbox: conversation rows and threads carry what outsiders wrote
  get_inbox_summary: READ,
  list_conversations: READ_EXTERNAL,
  get_conversation: READ_EXTERNAL,
  // discord
  list_discord_channels: READ,
  read_discord_messages: READ_EXTERNAL,
  list_discord_dm_contacts: READ,
  send_discord_message: SEND_MESSAGE,
  send_discord_dm: SEND_MESSAGE,
  delete_discord_message: DELETE_MESSAGE,
  create_discord_channel: CREATE_CHANNEL,
  // slack (assembled only while MAESTRO_SLACK_TOOLS is on)
  list_slack_channels: READ,
  read_slack_messages: READ_EXTERNAL,
  list_slack_members: READ,
  send_slack_message: SEND_MESSAGE,
  send_slack_dm: SEND_MESSAGE,
  delete_slack_message: DELETE_MESSAGE,
  create_slack_channel: CREATE_CHANNEL,
  // telegram
  list_telegram_chats: READ,
  read_telegram_messages: READ_EXTERNAL,
  send_telegram_message: SEND_MESSAGE,
  // whatsapp
  list_whatsapp_chats: READ,
  read_whatsapp_messages: READ_EXTERNAL,
  send_whatsapp_message: SEND_MESSAGE,
  // lookups with no workspace data
  search_media: READ,
  web_search: READ_EXTERNAL,
  navigate_to: READ,
  ask_user: READ,
};

/** The policy a tool is governed by: inline first, then the table. */
export function policyOf(
  tool: Pick<AgentToolDefinition, 'name' | 'policy'>,
): ToolDefinitionPolicy | undefined {
  return tool.policy ?? TOOL_POLICY[tool.name];
}

/** Appended to a card raised after the turn read outside content. */
export const TAINT_WARNING =
  'This turn read messages from outside your workspace — check the details before approving.';

/** What the gate needs for one turn. */
export interface GateDeps {
  access: Pick<WorkspaceAccessService, 'assertCan'>;
  /** Plan / launch gates. When absent, declared features are not checked. */
  features?: ToolFeatureChecker;
  /** The user's "confirm before sending" setting for this turn. */
  confirmBeforeSend: boolean;
}

const logger = new Logger('MaestroCapabilityGate');

/**
 * The model's arguments, minus any attempt to approve its own action. The
 * card time is the server's: kept only on the approved run, where it was
 * read back from the card the server stamped.
 */
function withoutConfirmed(
  args: Record<string, unknown>,
  approved: boolean,
): Record<string, unknown> {
  const rest = { ...args };
  delete rest.confirmed;
  if (!approved) delete rest[CARD_RAISED_AT];
  return rest;
}

function markTainted(ctx: ToolContext): void {
  if (ctx.turn) ctx.turn.tainted = true;
  else ctx.turn = { tainted: true };
}

/** Add what the app and the bridges need to know to a card. */
function decorateCard(
  result: unknown,
  policy: ToolPolicy,
  ctx: ToolContext,
): unknown {
  if (!isConfirmCard(result)) return result;
  const card: ConfirmCard = result;
  const tainted = ctx.turn?.tainted === true;
  const [first, ...rest] = card.questions;
  const questions =
    tainted && first
      ? [
          { ...first, question: `${first.question}\n\n${TAINT_WARNING}` },
          ...rest,
        ]
      : card.questions;
  const decorated: ConfirmCard = {
    ...card,
    questions,
    alwaysConfirm: policy.alwaysConfirm === true,
    tainted,
    approval: policy.bridge ?? 'web-only',
  };
  return decorated;
}

async function assertAccess(
  deps: GateDeps,
  tool: string,
  policy: ToolPolicy,
  ctx: ToolContext,
): Promise<void> {
  if (policy.access === 'read' || policy.access === 'self') return;
  try {
    await deps.access.assertCan(ctx.workspaceId, ctx.userId, policy.access);
  } catch (err) {
    if (err instanceof NotFoundException) {
      throw new Error(
        `Your role in this workspace does not allow this action (${tool}). Ask a workspace admin to change your role.`,
      );
    }
    throw err;
  }
}

/**
 * Wrap every tool so its policy is enforced on every call.
 *
 * Done on the handler, which every runtime and the approval path call, so a
 * confirm card is refused up front and an approved action is re-checked when
 * it actually runs — the role may have changed in between.
 *
 * Per call:
 *  1. no policy → refused (deny by default);
 *  2. a capability → the same role check as the REST route;
 *  3. plan / launch features → the injected checker;
 *  4. a model-supplied `confirmed` is dropped — only the server releases;
 *  5. R2 → a card, unless the server approved it (`ctx.approved`) or the
 *     user turned confirmation off for an action that is not alwaysConfirm.
 *     A released call reaches the handler with `confirmed: true`, so legacy
 *     handlers' own `isConfirmed()` checks pass;
 *  6. a `taints` tool marks the turn, and every later card carries a warning.
 *
 * Refusals are thrown as ordinary Errors: runTool turns them into an error
 * result the model reads and relays, instead of ending the turn.
 */
export function gateTools(
  tools: AgentToolDefinition[],
  deps: GateDeps,
): AgentToolDefinition[] {
  return tools.map((tool) => {
    const declared = policyOf(tool);
    if (!declared) {
      logger.error(
        `Tool "${tool.name}" has no policy; it will be refused when called`,
      );
    }

    return {
      ...tool,
      handler: async (rawArgs, ctx) => {
        if (!declared) {
          throw new Error(
            `${tool.name} is not available: it has no safety policy, so Maestro will not run it.`,
          );
        }
        const args = withoutConfirmed(rawArgs, ctx.approved === true);
        const policy = policyFor(declared, args);
        // Server-only keys arrive only on a released call, from the card's
        // stored pending action. Anything else passing them is the model.
        if (ctx.approved !== true) {
          for (const key of policy.pinKeys ?? []) delete args[key];
        }

        await assertAccess(deps, tool.name, policy, ctx);

        // Inline features plus the table for the older tools, so a gate
        // declared in either place is enforced.
        const features = [
          ...(policy.features ?? []),
          ...(TOOL_FEATURES[tool.name] ?? []),
        ];
        if (features.length && deps.features) {
          const refusal = await deps.features.check(features, ctx);
          if (refusal) throw new Error(refusal);
        }

        if (policy.risk === 'R2') {
          const needsCard =
            ctx.approved !== true &&
            (policy.alwaysConfirm === true || deps.confirmBeforeSend);
          if (needsCard) {
            if (policy.confirm) {
              const text = await policy.confirm(args, ctx);
              const card = decorateCard(
                confirmCard(text.summary, text.yesLabel),
                policy,
                ctx,
              ) as ConfirmCard;
              if (text.pin) {
                const allowed = new Set(policy.pinKeys ?? []);
                const stray = Object.keys(text.pin).filter(
                  (k) => !allowed.has(k),
                );
                if (stray.length) {
                  throw new Error(
                    `${tool.name} pinned keys its policy does not declare (${stray.join(', ')}), so Maestro will not run it.`,
                  );
                }
              }
              // Stamped here, not by runTool: the stored args must carry the
              // pin and the server's card time (see CARD_RAISED_AT), and
              // stampPendingAction leaves a stamped card be. The compose
              // tools' re-run args are replaced by `pin` in the next commit.
              const base = text.args
                ? withoutConfirmed(text.args, true)
                : args;
              card.pendingAction = {
                tool: tool.name,
                args: {
                  ...base,
                  ...text.pin,
                  [CARD_RAISED_AT]: new Date().toISOString(),
                },
                yesLabel: text.yesLabel,
              };
              return card;
            }
            // Only a legacy (TOOL_POLICY) handler may build its own card:
            // they all do when `confirmed` is unset, and assemble always
            // builds them with confirmBeforeSend on. A new tool declaring an
            // inline R2 policy must give `confirm`, or its handler would run
            // the action with no card at all.
            if (tool.policy !== undefined) {
              throw new Error(
                `${tool.name} cannot ask for confirmation (its policy has no confirm text), so Maestro will not run it.`,
              );
            }
            return decorateCard(await tool.handler(args, ctx), policy, ctx);
          }
          return tool.handler({ ...args, confirmed: true }, ctx);
        }

        const result = await tool.handler(args, ctx);
        if (policy.taints) markTainted(ctx);
        return result;
      },
    };
  });
}
