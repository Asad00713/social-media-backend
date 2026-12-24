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
   * Facts the server read while building the card (e.g. the post's version),
   * stored with the card's pending action and handed back to the handler on
   * release, so it can refuse when the thing changed after the user saw it.
   * Every key must be listed in the policy's `pinKeys`.
   */
  pin?: Record<string, unknown>;
  /**
   * The arguments the approval re-runs with, when they must differ from the
   * call's: a relative time ("tomorrow 09:00", "the next queue slot")
   * resolved to the instant the card names, so approving later cannot move
   * it. Built by the server, never by the model. Absent: the call's own.
   */
  args?: Record<string, unknown>;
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
   */
  pinKeys?: readonly string[];
}

/** A tool's policy: fixed, or chosen per call from the args. */
export type ToolDefinitionPolicy =
  | ToolPolicy
  | ((args: Record<string, unknown>) => ToolPolicy);

/**
 * The moment a confirm card was raised, pinned by the SERVER into the card's
 * stored arguments, so the approved run can tell what changed since (e.g. a
 * teammate replying first). A value the model passes is dropped by the gate;
 * a tool that wants it declares this key in its input schema.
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
