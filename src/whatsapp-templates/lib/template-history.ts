// A template language's History, as the E1 detail lists it (spec §5.4).
// Labels and details are rendered here, in the workspace time zone; the
// frontend shows them as they come.

import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import type { WhatsAppTemplateEvent } from '../../drizzle/schema/whatsapp-template-records.schema';
import type {
  TemplateLanguageDetail,
  UiStatus,
  UserRef,
} from '../types/template-api.types';
import { formatTemplateDate } from './template-dates';
import { rejectionLabel, toUiStatus } from './template-status';

/** The parts of a `whatsapp_template_events` row History reads. */
export type TemplateEvent = Pick<
  WhatsAppTemplateEvent,
  'type' | 'fromStatus' | 'toStatus' | 'data' | 'actorUserId' | 'createdAt'
>;

export type HistoryItem = TemplateLanguageDetail['history'][number];

type HistoryRow = Pick<
  WhatsAppMessageTemplate,
  'status' | 'lastEditedAt' | 'lastEditedByUserId' | 'updatedAt'
>;

const MINUTE_MS = 60 * 1000;

const CATEGORY_LABEL: Record<string, string> = {
  MARKETING: 'Marketing',
  UTILITY: 'Utility',
  AUTHENTICATION: 'Authentication',
};

/** Meta's quality value, best first, with its label. */
const QUALITY: Record<string, { rank: number; label: string }> = {
  GREEN: { rank: 3, label: 'High' },
  YELLOW: { rank: 2, label: 'Medium' },
  RED: { rank: 1, label: 'Low' },
};

const PAUSE_HOURS: Record<string, number> = {
  FIRST_PAUSE: 3,
  SECOND_PAUSE: 6,
};

/** NEW copy: statuses §5.4 has no row for. */
const OTHER_STATUS_LABEL: Record<string, string> = {
  PENDING: 'In review',
  IN_APPEAL: 'Appealed',
  REINSTATED: 'Reinstated',
  UNARCHIVED: 'Unarchived',
  ARCHIVED: 'Archived',
  FLAGGED: 'Flagged by Meta',
  LIMIT_EXCEEDED: 'Limit reached',
  LOCKED: 'Locked by Meta',
  DELETED: 'Deleted',
  PENDING_DELETION: 'Being deleted',
  DRAFT: 'Back to draft',
};

const REVIEW_STARTS = ['submitted', 'edited'] as const;

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function categoryLabel(c: string): string {
  return Object.hasOwn(CATEGORY_LABEL, c)
    ? CATEGORY_LABEL[c]
    : c.charAt(0) + c.slice(1).toLowerCase();
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

function glyphOf(status: string): UiStatus {
  const ui = toUiStatus(status);
  return ui === 'hidden' ? 'archived' : ui;
}

function withUser(text: string, user: UserRef | null): string {
  return user ? `${text} · ${user.name}` : text;
}

/** `{label, detail, glyph}`; null = not shown in History. */
type Rendered = Pick<HistoryItem, 'label' | 'detail' | 'glyph'> | null;

/**
 * Newest first. `test_sent` and `components_changed` never show; a DRAFT row
 * gets a synthetic "Draft saved" on top. `{n} min in review` counts from the
 * submit or edit that started the review (a status move into PENDING that a
 * submit or edit already announced is not listed again).
 */
export function historyOf(
  row: HistoryRow,
  events: TemplateEvent[],
  users: Map<string, UserRef>,
  tz: string,
  now: Date,
): HistoryItem[] {
  const fmt = (d: Date, style: 'date' | 'datetime' | 'relative') =>
    formatTemplateDate(d, tz, style, now);
  const userOf = (id: string | null) => (id ? (users.get(id) ?? null) : null);

  const ordered = events
    .map((e, i) => ({ e, i }))
    .sort(
      (a, b) => a.e.createdAt.getTime() - b.e.createdAt.getTime() || a.i - b.i,
    )
    .map(({ e }) => e);

  const out: HistoryItem[] = [];
  let reviewStart: Date | null = null;
  let lastShownType: string | null = null;
  let sawEdit = false;

  const status = (e: TemplateEvent): Rendered => {
    const to = (e.toStatus ?? '').toUpperCase();
    const data = e.data ?? {};
    const at = e.createdAt;
    if (to === 'SUBMITTING') return null;
    if (to === 'PENDING') {
      // "Submitted" / "Edited and submitted" already said so.
      if (
        lastShownType !== null &&
        (REVIEW_STARTS as readonly string[]).includes(lastShownType)
      ) {
        return null;
      }
      reviewStart = at;
      return {
        label: OTHER_STATUS_LABEL.PENDING,
        detail: fmt(at, 'datetime'),
        glyph: 'in_review',
      };
    }
    if (to === 'APPROVED') {
      const started: Date | null = reviewStart;
      reviewStart = null;
      const category = str(data.category);
      const requested = str(data.requestedCategory);
      if (category && requested && category !== requested) {
        return {
          label: `Approved as ${categoryLabel(category)}`,
          detail: `${fmt(at, 'date')} · you chose ${categoryLabel(requested)}`,
          glyph: 'active',
        };
      }
      const minutes =
        started === null
          ? null
          : Math.max(
              1,
              Math.round((at.getTime() - started.getTime()) / MINUTE_MS),
            );
      return {
        label: sawEdit ? 'Approved again' : 'Approved',
        detail:
          minutes === null
            ? fmt(at, 'datetime')
            : `${fmt(at, 'datetime')} · ${minutes} min in review`,
        glyph: 'active',
      };
    }
    if (to === 'REJECTED') {
      reviewStart = null;
      const reason = rejectionLabel(str(data.reason));
      return {
        label: reason ? `Rejected: ${lowerFirst(reason)}` : 'Rejected',
        detail: fmt(at, 'datetime'),
        glyph: 'rejected',
      };
    }
    if (to === 'PAUSED') {
      const hours = PAUSE_HOURS[str(data.pauseReason) ?? ''];
      // RATE_LIMITING_PAUSE (ruling) and an unknown reason: not a quality pause.
      return hours === undefined
        ? { label: 'Paused', detail: fmt(at, 'datetime'), glyph: 'paused' }
        : {
            label: `Paused for ${hours} hours`,
            detail: `${fmt(at, 'datetime')} · quality low`,
            glyph: 'paused',
          };
    }
    if (to === 'DISABLED') {
      return {
        label: 'Disabled',
        detail: fmt(at, 'datetime'),
        glyph: 'disabled',
      };
    }
    return {
      label: Object.hasOwn(OTHER_STATUS_LABEL, to)
        ? OTHER_STATUS_LABEL[to]
        : `Meta set it to ${to.toLowerCase().replace(/_/g, ' ') || 'a new status'}`,
      detail: fmt(at, 'datetime'),
      glyph: glyphOf(to),
    };
  };

  const render = (e: TemplateEvent): Rendered => {
    const data = e.data ?? {};
    const at = e.createdAt;
    switch (e.type) {
      case 'draft_created':
        return {
          label: 'Draft started',
          detail: fmt(at, 'date'),
          glyph: 'draft',
        };
      case 'submitted':
        reviewStart = at;
        return {
          label: 'Submitted',
          detail: withUser(fmt(at, 'datetime'), userOf(e.actorUserId)),
          glyph: 'in_review',
        };
      case 'edited':
        reviewStart = at;
        sawEdit = true;
        return {
          label: 'Edited and submitted',
          detail: withUser(fmt(at, 'datetime'), userOf(e.actorUserId)),
          glyph: 'in_review',
        };
      case 'status_changed':
        return status(e);
      case 'quality_changed': {
        const next = QUALITY[str(data.newQuality) ?? ''];
        const prev = QUALITY[str(data.previousQuality) ?? ''];
        // NEW copy for a first rating and for a score Meta no longer knows.
        const label = !next
          ? 'Quality pending'
          : !prev
            ? `Quality is ${next.label}`
            : next.rank < prev.rank
              ? `Quality dropped to ${next.label}`
              : `Quality rose to ${next.label}`;
        return { label, detail: fmt(at, 'date'), glyph: 'active' };
      }
      case 'category_changed': {
        const moved = str(data.newCategory);
        const was = str(data.previousCategory);
        return {
          label: moved
            ? `Meta moved it to ${categoryLabel(moved)}`
            : 'Meta moved it to a new category',
          detail: was
            ? `${fmt(at, 'date')} · was ${categoryLabel(was)}`
            : fmt(at, 'date'),
          glyph: 'warn',
        };
      }
      default:
        // test_sent (spec §5.4), components_changed (no §5.4 row), unknown.
        return null;
    }
  };

  for (const e of ordered) {
    const shown = render(e);
    if (!shown) continue;
    lastShownType = e.type;
    out.push({
      type: e.type,
      label: shown.label,
      at: e.createdAt.toISOString(),
      actor: userOf(e.actorUserId),
      detail: shown.detail,
      glyph: shown.glyph,
    });
  }

  if (row.status === 'DRAFT') {
    const savedAt = row.lastEditedAt ?? row.updatedAt;
    const by = userOf(row.lastEditedByUserId);
    out.push({
      type: 'draft_saved',
      label: 'Draft saved',
      at: savedAt.toISOString(),
      actor: by,
      detail: withUser(fmt(savedAt, 'relative'), by),
      glyph: 'draft',
    });
  }

  return out.reverse();
}
