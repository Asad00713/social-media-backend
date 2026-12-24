import type { Capability } from '../../workspace-members/role-capabilities';
import type { PlanFeature } from '../../billing/plan/plan-features';
import type { ToolContext } from '../maestro.types';

/**
 * What a Maestro tool may do, and under which conditions — declared once per
 * tool and enforced centrally by `gateTools` (capability-gate.ts).
 *
 * ## Risk tiers
 *
 *  - R0  read only. Runs directly.
 *  - R1  a reversible in-app write (save a draft, add a note, star an item).
 *        Runs directly, no card.
 *  - R2  outward or hard to undo (publish, reply, delete, approve, invite).
 *        Runs only after the user approved a confirm card. The release comes
 *        from the SERVER (`ctx.approved`, set by resolveApproval) — a model
 *        passing `confirmed:true` is ignored.
 *  - R3  never done by Maestro. Such actions are not tools; `navigate_to`
 *        links the user to the screen instead.
 *
 * ## Deny by default
 *
 * A tool with no policy (neither inline `policy` nor a `TOOL_POLICY` entry)
 * is refused at run time and fails capability-gate.spec.
 */
export type ToolRisk = 'R0' | 'R1' | 'R2';

/**
 * Who may run the action.
 *  - a Capability: the same role check as the REST route doing the same thing
 *  - 'read': any member (membership is re-checked at turn start)
 *  - 'self': acts only on the caller's own account (profile, own invitations)
 */
export type ToolAccess = Capability | 'read' | 'self';

/** A plan feature, or one of the launch allowlists, the action needs. */
export type ToolFeature =
  | { plan: PlanFeature }
  | { launch: 'whatsapp' | 'campaigns' | 'slack' | 'discord' };

/** The text the server shows on a confirm card. Built from the args, never by the model. */
export interface ConfirmText {
  /** Plain description of exactly what will happen. */
  summary: string;
  /** The affirmative button, e.g. "Yes, publish". */
  yesLabel: string;
  /**
   * Facts the server read while building the card (e.g. the post's version,
   * or "tomorrow 09:00" resolved to the instant the card names), stored with
   * the card's pending action and handed back to the handler on release, so
   * it can refuse when the thing changed after the user saw it — or run at
   * exactly what the card said. Every key must be listed in the policy's
   * `pinKeys`; the gate adds `cardRaisedAt` (CARD_RAISED_AT) itself.
   */
  pin?: Record<string, unknown>;
}

/**
 * How one action is governed. A tool whose actions differ (e.g. one tool that
 * can `list` and `delete`) returns a different policy per args via the
 * function form of `ToolDefinitionPolicy`.
 */
export interface ToolPolicy {
  access: ToolAccess;
  risk: ToolRisk;
  /**
   * Confirm even when the user turned "confirm before sending" off.
   * Owner decision 2026-12-24: delete, approve/reject, team changes, billing
   * changes, channel disconnect, paid WhatsApp template, report send/share
   * outside, campaign launch.
   */
  alwaysConfirm?: boolean;
  /** Plan / launch gates, checked like the REST route checks them. */
  features?: ToolFeature[];
  /**
   * On a bridge (Telegram/WhatsApp), may a typed "yes" release this R2
   * action? Owner decision: post schedule/publish and replies — yes; team,
   * billing and delete — no, the card is approved in the web app.
   * Default for R2: 'web-only'.
   */
  bridge?: 'typed-yes' | 'web-only';
  /**
   * Server-built card text for an R2 action. When absent, the handler builds
   * its own card (legacy tools) via `confirmCard(...)`.
   *
   * May be async, to name the thing from the database (a post's caption, its
   * author) rather than from the model's words. A throw refuses the action
   * before any card is shown — e.g. an id from another workspace.
   */
  confirm?: (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) => ConfirmText | Promise<ConfirmText>;
  /**
   * The same, read from the service first: a card that states a price, a
   * date or a person's name reads it from the server (a plan-change preview,
   * the member being removed) rather than from the model's args. A throw
   * refuses the action with no card. Takes precedence over `confirm`.
   */
  confirmAsync?: (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<ConfirmText>;
  /**
   * The result carries content written by someone outside the workspace
   * (inbox messages, comments, web pages). Running it marks the turn tainted:
   * later R2 cards in the same turn carry a warning.
   */
  taints?: boolean;
  /**
   * Argument keys only the server sets, through `ConfirmText.pin`. On a call
   * the server has not released they are stripped, so the model cannot
   * pre-set them. They must also be in the tool's inputSchema (optional),
   * or the approval path's schema parse would drop them.
   *
   * `cardRaisedAt` is implicitly a pin key of every tool: the gate pins it
   * on every card it raises and strips it from every unreleased call. A tool
   * that reads it still declares it in its inputSchema (not in pinKeys).
   *
   * A tool whose policy is chosen per call must give the same pinKeys on
   * every branch, R0/R1 included: a key stripped only on the R2 branch could
   * be passed by the model on a call that is not R2.
   */
  pinKeys?: readonly string[];
}

/** A tool's policy: fixed, or chosen per call from the args. */
export type ToolDefinitionPolicy =
  | ToolPolicy
  | ((args: Record<string, unknown>) => ToolPolicy);

/**
 * The moment a confirm card was raised (ISO), pinned by the GATE into every
 * card it raises, so the approved run can tell what changed since (e.g. a
 * teammate replying first). An implicit pin key of every tool: a value on a
 * call the server has not released is dropped. A tool that wants it declares
 * this key in its input schema, or the approval path's parse drops it.
 */
export const CARD_RAISED_AT = 'cardRaisedAt';

/** Resolve the policy for one call. */
export function policyFor(
  p: ToolDefinitionPolicy,
  args: Record<string, unknown>,
): ToolPolicy {
  return typeof p === 'function' ? p(args) : p;
}

/** Shorthands for the common shapes. */
export const READ: ToolPolicy = { access: 'read', risk: 'R0' };
export const READ_EXTERNAL: ToolPolicy = {
  access: 'read',
  risk: 'R0',
  taints: true,
};
