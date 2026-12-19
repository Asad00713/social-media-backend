// Hand-rolled on purpose (no package applies): this is our own no-overwrite
// import rule (D8). An import only ever fills what is empty; the SQL repeats
// the rule with COALESCE so a bug here still cannot blank or replace data.

import { TAGS_MAX, type CleanContact } from './contact-rules';

export interface ExistingContact {
  id: string;
  name: string | null;
  phoneE164: string | null;
  email: string | null;
  tags: string[];
}

export type RowOutcome = 'created' | 'updated' | 'unchanged';

export interface BatchPlan {
  inserts: CleanContact[];
  updates: ExistingContact[];
  outcomes: RowOutcome[];
}

/** A contact the batch can still change: a stored one or a pending insert. */
interface Slot {
  data: CleanContact | ExistingContact;
  existing: boolean;
  changed: boolean;
}

/** Existing tags first, then the new ones, case-insensitively, up to TAGS_MAX. */
function unionTags(current: string[], incoming: string[]): string[] {
  const seen = new Set(current.map((t) => t.toLowerCase()));
  const out = [...current];
  for (const tag of incoming) {
    if (out.length >= TAGS_MAX) break;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/**
 * Plans one batch against the contacts already stored. A row matches by phone
 * first, then by email (any case). A match is only ever filled where it is
 * empty, never overwritten; an email another contact owns is not copied.
 * Rows that repeat inside the batch merge into the pending insert.
 */
export function planBatch(
  rows: CleanContact[],
  existing: ExistingContact[],
): BatchPlan {
  const byPhone = new Map<string, Slot>();
  const byEmail = new Map<string, Slot>();
  const index = (slot: Slot) => {
    if (slot.data.phoneE164) byPhone.set(slot.data.phoneE164, slot);
    if (slot.data.email) byEmail.set(slot.data.email.toLowerCase(), slot);
  };

  const slots: Slot[] = existing.map((e) => ({
    data: { ...e, tags: [...e.tags] },
    existing: true,
    changed: false,
  }));
  slots.forEach(index);

  const pending: Slot[] = [];
  const outcomes: RowOutcome[] = [];

  for (const row of rows) {
    const emailKey = row.email ? row.email.toLowerCase() : null;
    const target =
      (row.phoneE164 ? byPhone.get(row.phoneE164) : undefined) ??
      (emailKey ? byEmail.get(emailKey) : undefined);

    if (!target) {
      const slot: Slot = {
        data: { ...row, tags: [...row.tags] },
        existing: false,
        changed: false,
      };
      pending.push(slot);
      index(slot);
      outcomes.push('created');
      continue;
    }

    const d = target.data;
    let touched = false;
    if (!d.name && row.name) {
      d.name = row.name;
      touched = true;
    }
    if (!d.phoneE164 && row.phoneE164) {
      d.phoneE164 = row.phoneE164;
      byPhone.set(row.phoneE164, target);
      touched = true;
    }
    if (!d.email && row.email && emailKey) {
      const owner = byEmail.get(emailKey);
      if (!owner || owner === target) {
        d.email = row.email;
        byEmail.set(emailKey, target);
        touched = true;
      }
    }
    const tags = unionTags(d.tags, row.tags);
    if (tags.length !== d.tags.length) {
      d.tags = tags;
      touched = true;
    }
    if (touched) target.changed = true;
    outcomes.push(touched ? 'updated' : 'unchanged');
  }

  return {
    inserts: pending.map((s) => s.data as CleanContact),
    updates: slots
      .filter((s) => s.changed)
      .map((s) => s.data as ExistingContact),
    outcomes,
  };
}
