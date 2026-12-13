import { createHash } from 'node:crypto';
import {
  FREE_PLAN_CODE,
  entitledPlanCode,
  isPaidPlan,
} from '../../billing/paid-only-platforms';
import type { MarketingContactStatus } from '../../drizzle/schema/marketing.schema';

/**
 * What Sender should hold for one user, and what to do to get it there.
 *
 * Pure on purpose: the push cron and the processor both call `decideSync` on
 * the same row shape (one query, `MarketingContactsRepository.loadRows`), so
 * "does this user need a job?" and "what does the job do?" cannot disagree.
 *
 * Hand-written rather than a package: these rules are this product's own
 * (who is eligible, what the segment fields mean), not a general problem.
 */

/** The custom fields created in Sender, by title, with their Sender type. */
export const MARKETING_FIELDS = [
  { title: 'schedura_user_id', type: 'text' },
  { title: 'plan', type: 'text' },
  { title: 'is_paid', type: 'text' },
  { title: 'payment_status', type: 'text' },
  { title: 'email_verified', type: 'text' },
  { title: 'account_status', type: 'text' },
  { title: 'country_code', type: 'text' },
  { title: 'workspace_count', type: 'number' },
  { title: 'has_workspace', type: 'text' },
  { title: 'signup_date', type: 'datetime' },
  { title: 'last_login_date', type: 'datetime' },
] as const;

export type MarketingFieldTitle = (typeof MARKETING_FIELDS)[number]['title'];

/** The one group every synced subscriber is added to. */
export const MARKETING_GROUP_TITLE = 'Schedura users';

/**
 * A failed contact is retried by every push run (5 minutes) this many times;
 * after that at most once per RETRY_SLOW_INTERVAL (the SQL computes
 * `recentlyAttempted` against it). Never dropped: an unsubscribe or a removal
 * that stops retrying would be a promise broken for good.
 */
export const MAX_FAILED_ATTEMPTS = 5;
export const RETRY_SLOW_INTERVAL = '1 hour';

/** The suffix account deletion gives an anonymised address. */
const ANONYMISED_SUFFIX = '@deleted.invalid';

export type PaymentStatus = 'active' | 'past_due' | 'canceled' | 'none';

/** One row of the payload query: a user, a contact, or both. */
export interface ContactSyncRow {
  userId: string;
  /** False when only a contact row is left (the user was hard-deleted). */
  userExists: boolean;
  /** lower(trim(users.email)); null when the user row is gone. */
  email: string | null;
  name: string | null;
  isEmailVerified: boolean | null;
  isActive: boolean | null;
  countryCode: string | null;
  isDeleted: boolean;
  /** The email is in email_suppressions (hard bounce or complaint). */
  suppressed: boolean;
  /** YYYY-MM-DD, already cut to the day by the query. */
  signupDate: string | null;
  /** YYYY-MM-DD: date granularity, so many logins a day push at most once. */
  lastLoginDate: string | null;
  optedOut: boolean;
  planCode: string | null;
  subscriptionStatus: string | null;
  /** Owned, non-deleted workspaces. */
  workspaceCount: number;
  contactExists: boolean;
  /** The email last pushed to Sender: what a delete must name. */
  contactEmail: string | null;
  contactStatus: MarketingContactStatus | null;
  contactHash: string | null;
  /** Consecutive failures; 0 after any success. */
  contactAttempts: number;
  /** Sender's id for the subscriber, from a create response. */
  contactSubscriberId: string | null;
  /** last_attempt_at is within RETRY_SLOW_INTERVAL (computed in SQL). */
  recentlyAttempted: boolean;
  /** Set only by the user's own re-opt-in (PUT /users/me/marketing-emails). */
  resubscribeRequested: boolean;
}

export interface SenderPayload {
  email: string;
  firstname: string;
  lastname: string;
  fields: {
    schedura_user_id: string;
    plan: string;
    is_paid: 'yes' | 'no';
    payment_status: PaymentStatus;
    email_verified: 'yes' | 'no';
    account_status: 'active' | 'suspended';
    country_code: string;
    workspace_count: number;
    has_workspace: 'yes' | 'no';
    signup_date: string;
    last_login_date: string;
  };
}

export type SyncAction =
  | { kind: 'none' }
  /**
   * DELETE the subscriber named by the stored email. `forget`: the account
   * is gone (deleted, anonymised or hard-deleted), so the contact ROW is
   * deleted too and the address survives nowhere next to the user id.
   * Otherwise the row stays `removed`, holding `currentEmail`.
   */
  | {
      kind: 'remove';
      email: string;
      subscriberId: string | null;
      forget: boolean;
      currentEmail: string | null;
    }
  /** PATCH UNSUBSCRIBED, once. Never creates a subscriber. */
  | {
      kind: 'unsubscribe';
      email: string;
      subscriberId: string | null;
      hash: string;
    }
  /**
   * POST (an upsert). `replaceEmail`: delete that old subscriber first.
   * `reactivate`: follow with PATCH ACTIVE. True only for a user's own
   * re-opt-in; nothing in the sync itself ever sets it.
   */
  | {
      kind: 'upsert';
      payload: SenderPayload;
      hash: string;
      replaceEmail: string | null;
      /** The stored Sender id of the current (or replaced) subscriber. */
      subscriberId: string | null;
      reactivate: boolean;
    };

const yesNo = (v: boolean): 'yes' | 'no' => (v ? 'yes' : 'no');

export function splitName(name: string | null): {
  firstname: string;
  lastname: string;
} {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return { firstname: words[0] ?? '', lastname: words.slice(1).join(' ') };
}

/**
 * The subscription's billing state, folded to four values for segmenting.
 * A FREE row that is `active` bills nothing, so it reads `none`; a FREE row
 * left `canceled` by a downgrade keeps `canceled` (a win-back segment).
 * Trialing and paused are not paying either: `none`.
 */
export function paymentStatusOf(
  planCode: string | null,
  status: string | null,
): PaymentStatus {
  if (!planCode || !status) return 'none';
  const s = status.toLowerCase();
  if (s === 'active') return planCode === FREE_PLAN_CODE ? 'none' : 'active';
  if (s === 'past_due' || s === 'unpaid' || s === 'incomplete') {
    return 'past_due';
  }
  if (
    s === 'canceled' ||
    s === 'cancelled' ||
    s === 'expired' ||
    s === 'incomplete_expired'
  ) {
    return 'canceled';
  }
  return 'none';
}

export function buildPayload(row: ContactSyncRow): SenderPayload {
  // The plan the account is ENTITLED to, the rule the limits use, so the
  // segment never disagrees with what the customer is shown.
  const plan = entitledPlanCode(
    row.planCode && row.subscriptionStatus
      ? { planCode: row.planCode, status: row.subscriptionStatus }
      : null,
  );
  const country = (row.countryCode ?? '').trim().toUpperCase();
  const workspaces = Math.max(0, Number(row.workspaceCount) || 0);
  return {
    email: row.email ?? '',
    ...splitName(row.name),
    fields: {
      schedura_user_id: row.userId,
      plan: plan.toLowerCase(),
      is_paid: yesNo(isPaidPlan(plan)),
      payment_status: paymentStatusOf(row.planCode, row.subscriptionStatus),
      email_verified: yesNo(row.isEmailVerified === true),
      account_status: row.isActive === false ? 'suspended' : 'active',
      country_code: /^[A-Z]{2}$/.test(country) ? country : '',
      workspace_count: workspaces,
      has_workspace: yesNo(workspaces > 0),
      signup_date: row.signupDate ?? '',
      // Empty clears the Sender field (verified against the API).
      last_login_date: row.lastLoginDate ?? '',
    },
  };
}

const sha256 = (s: string): string =>
  createHash('sha256').update(s).digest('hex');

/** Stable: keys are written in a fixed order by buildPayload. */
export function hashPayload(payload: SenderPayload): string {
  return sha256(JSON.stringify({ v: 1, payload }));
}

/**
 * What an opted-out user's contact is hashed to once UNSUBSCRIBED is sent.
 * Independent of every field, so field changes after an opt-out push nothing.
 */
export function optOutHash(email: string): string {
  return sha256(JSON.stringify({ v: 1, unsubscribed: true, email }));
}

export function isEligible(row: ContactSyncRow): boolean {
  return (
    row.userExists &&
    !row.isDeleted &&
    !!row.email &&
    !row.email.endsWith(ANONYMISED_SUFFIX) &&
    !row.suppressed
  );
}

/**
 * A contact whose last attempt did not land. Never capped here: the push
 * cron spaces the retries out (isBackedOff), and the processor always tries.
 */
function retryable(row: ContactSyncRow): boolean {
  return row.contactStatus === 'pending' || row.contactStatus === 'failed';
}

/**
 * The push cron skips this contact on this run: it failed MAX_FAILED_ATTEMPTS
 * times in a row and was tried within RETRY_SLOW_INTERVAL. It is retried once
 * that interval has passed, forever, until it lands (or an admin run resets
 * the count). A Sender outage therefore costs one call per contact per hour,
 * not one every five minutes, and strands nobody.
 */
export function isBackedOff(row: ContactSyncRow): boolean {
  return (
    row.contactStatus === 'failed' &&
    row.contactAttempts >= MAX_FAILED_ATTEMPTS &&
    row.recentlyAttempted
  );
}

export function decideSync(row: ContactSyncRow): SyncAction {
  // A contact Sender (probably) holds: anything but `removed`.
  const live = row.contactExists && row.contactStatus !== 'removed';

  if (!isEligible(row)) {
    if (!live || !row.contactEmail) return { kind: 'none' };
    const forget =
      !row.userExists ||
      row.isDeleted ||
      !row.email ||
      row.email.endsWith(ANONYMISED_SUFFIX);
    return {
      kind: 'remove',
      email: row.contactEmail,
      subscriberId: row.contactSubscriberId,
      forget,
      currentEmail: forget ? null : row.email,
    };
  }
  const email = row.email!;

  if (row.optedOut) {
    // Never CREATE a subscriber for someone who said no.
    if (!live || !row.contactEmail) return { kind: 'none' };
    // The old address goes; the new one is not created.
    if (row.contactEmail !== email) {
      return {
        kind: 'remove',
        email: row.contactEmail,
        subscriberId: row.contactSubscriberId,
        forget: false,
        currentEmail: email,
      };
    }
    const hash = optOutHash(email);
    if (row.contactHash === hash && !retryable(row)) return { kind: 'none' };
    return {
      kind: 'unsubscribe',
      email,
      subscriberId: row.contactSubscriberId,
      hash,
    };
  }

  const payload = buildPayload(row);
  const hash = hashPayload(payload);
  const replaceEmail =
    live && row.contactEmail && row.contactEmail !== email
      ? row.contactEmail
      : null;
  const reactivate = row.resubscribeRequested;

  const needed =
    !live ||
    replaceEmail !== null ||
    reactivate ||
    row.contactHash !== hash ||
    retryable(row);
  if (!needed) return { kind: 'none' };
  return {
    kind: 'upsert',
    payload,
    hash,
    replaceEmail,
    subscriberId: live ? row.contactSubscriberId : null,
    reactivate,
  };
}
