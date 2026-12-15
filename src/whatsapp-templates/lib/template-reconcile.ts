// The per-WABA diff of the template mirror against Meta's list (spec §5.8).
// Pure: the rules with real risk (adoption, revert, delete + lock) are tested
// without a database. Hand-written: these are this product's own sync rules.

import type { MappedMetaTemplate } from '../../channels/services/whatsapp-template.util';

/** Fetch-on-load is a backstop for missed webhooks, not a live feed: once
 *  every 5 minutes per WABA is ample, and Meta rate-limits per WABA. */
export const SYNC_MIN_INTERVAL_MS = 5 * 60_000;

/** A SUBMITTING row with no Meta match after this long goes back to DRAFT. */
export const SUBMITTING_REVERT_MS = 10 * 60_000;

/**
 * Whether a WABA is due a sync. The clock is the later of the last success
 * and the last failure (ruling), so a failing WABA is not retried on every
 * list load. `force` (the user's own Sync) always syncs.
 */
export function shouldSyncWaba(
  state: {
    lastSyncedAt: Date | null;
    lastSyncError: { at: string } | null;
  } | null,
  now: Date,
  force = false,
): boolean {
  if (force || !state) return true;
  const times = [
    state.lastSyncedAt?.getTime(),
    state.lastSyncError ? Date.parse(state.lastSyncError.at) : undefined,
  ].filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
  if (times.length === 0) return true;
  return now.getTime() - Math.max(...times) >= SYNC_MIN_INTERVAL_MS;
}

export interface ReconcileInput {
  /** Meta rows of (workspace, WABA): `meta_template_id IS NOT NULL`. */
  existing: {
    id: string;
    metaTemplateId: string;
    firstApprovedAt: Date | null;
    name: string;
    language: string;
  }[];
  /** Local SUBMITTING rows of (workspace, WABA). */
  submitting: {
    id: string;
    name: string;
    language: string;
    submittedAt: Date | null;
  }[];
  incoming: MappedMetaTemplate[];
  now: Date;
}

export interface ReconcilePlan {
  toInsert: MappedMetaTemplate[];
  toUpdate: { id: string; row: MappedMetaTemplate }[];
  toAdopt: { id: string; row: MappedMetaTemplate }[];
  /** `lock` = the row was ever approved: Meta locks the name for 30 days. */
  toDelete: { id: string; lock: boolean; name: string; language: string }[];
  /** SUBMITTING row ids that go back to DRAFT. */
  toRevert: string[];
}

const nameKey = (name: string, language: string) => `${name}\u0000${language}`;

/**
 * Diff the mirror against Meta's list. An incoming template matches an
 * existing row by Meta id (update, even when the name changed); otherwise the
 * SUBMITTING row with its (name, language) adopts it; otherwise it is new.
 * Existing rows Meta no longer returns are deleted outright: Meta deletion is
 * permanent, and a ghost row would offer a restore that cannot work.
 * Local rows (DRAFT, SUBMITTING) are never in `existing`, so they are never
 * deleted here; a SUBMITTING row is only adopted or reverted.
 */
export function reconcileWaba(input: ReconcileInput): ReconcilePlan {
  const byMetaId = new Map(input.existing.map((e) => [e.metaTemplateId, e]));
  const submittingByName = new Map(
    input.submitting.map((s) => [nameKey(s.name, s.language), s]),
  );
  const seenExisting = new Set<string>();
  const seenMetaIds = new Set<string>();
  const adopted = new Set<string>();

  const plan: ReconcilePlan = {
    toInsert: [],
    toUpdate: [],
    toAdopt: [],
    toDelete: [],
    toRevert: [],
  };

  for (const row of input.incoming) {
    // Meta's paging can repeat a row; the first copy wins.
    if (seenMetaIds.has(row.metaTemplateId)) continue;
    seenMetaIds.add(row.metaTemplateId);

    const match = byMetaId.get(row.metaTemplateId);
    if (match) {
      seenExisting.add(match.id);
      plan.toUpdate.push({ id: match.id, row });
      continue;
    }
    const submitting = submittingByName.get(nameKey(row.name, row.language));
    if (submitting && !adopted.has(submitting.id)) {
      adopted.add(submitting.id);
      plan.toAdopt.push({ id: submitting.id, row });
      continue;
    }
    plan.toInsert.push(row);
  }

  for (const e of input.existing) {
    if (seenExisting.has(e.id)) continue;
    plan.toDelete.push({
      id: e.id,
      lock: e.firstApprovedAt !== null,
      name: e.name,
      language: e.language,
    });
  }

  const now = input.now.getTime();
  for (const s of input.submitting) {
    if (adopted.has(s.id)) continue;
    if (s.submittedAt === null) {
      plan.toRevert.push(s.id);
      continue;
    }
    if (now - s.submittedAt.getTime() >= SUBMITTING_REVERT_MS) {
      plan.toRevert.push(s.id);
    }
  }

  return plan;
}
