// Rows of `whatsapp_message_templates` to the read shapes of spec §4
// (TemplateLanguage, TemplateLanguageDetail, TemplateGroupSummary). Pure: the
// caller loads users, saved places and the time zone once (PresentCtx).
// Mirrors socialmedia-frontend src/features/whatsapp-templates/types/template-read.ts.

import {
  WHATSAPP_TEMPLATE_CATEGORY,
  type WhatsAppMessageTemplate,
} from '../../drizzle/schema/whatsapp-templates.schema';
import {
  buildPreview,
  type SavedPlaceRef,
} from '../spec/whatsapp-template-preview';
import type {
  PreviewModel,
  TemplateGroupSummary,
  TemplateLanguage,
  TemplateLanguageDetail,
  UiStatus,
  UserRef,
} from '../types/template-api.types';
import type {
  TemplateCategory,
  TemplateType,
} from '../types/template-spec.types';
import { historyOf, type TemplateEvent } from './template-history';
import { computeEditQuota } from './template-quota';
import {
  isSendableStatus,
  rejectionLabel,
  toQuality,
  toUiStatus,
} from './template-status';

export interface Viewer {
  canManage: boolean;
}

export interface PresentCtx {
  viewer: Viewer;
  users: Map<string, UserRef>;
  places: Map<string, SavedPlaceRef>;
  timeZone: string;
  now: Date;
}

const IN_REVIEW_STATUSES = ['PENDING', 'IN_APPEAL', 'SUBMITTING'];

/** The bubble of a row whose stored spec or components cannot be drawn. */
const EMPTY_PREVIEW: PreviewModel = {
  header: null,
  body: '',
  footer: null,
  buttons: [],
  cards: null,
  callPermission: false,
};

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function uiStatusOf(row: Pick<WhatsAppMessageTemplate, 'status'>): UiStatus {
  const ui = toUiStatus(row.status);
  // Hidden rows are never listed; one read directly shows as archived.
  return ui === 'hidden' ? 'archived' : ui;
}

function categoryOrNull(v: string | null): TemplateCategory | null {
  return v !== null &&
    (WHATSAPP_TEMPLATE_CATEGORY as readonly string[]).includes(v)
    ? (v as TemplateCategory)
    : null;
}

export function typeOf(row: WhatsAppMessageTemplate): TemplateType {
  return row.templateType ?? row.spec?.type ?? 'OTHER';
}

function userOf(ctx: PresentCtx, id: string | null): UserRef | null {
  return id ? (ctx.users.get(id) ?? null) : null;
}

/** Meta's id, never for a row Meta has not answered for yet. */
function metaIdOf(row: WhatsAppMessageTemplate, ui: UiStatus): string | null {
  if (ui === 'draft' || ui === 'submitting') return null;
  return row.metaTemplateId || null;
}

export function previewOf(
  row: WhatsAppMessageTemplate,
  places: Map<string, SavedPlaceRef>,
): PreviewModel {
  const components = Array.isArray(row.components) ? row.components : [];
  try {
    return buildPreview(row.spec ?? null, components, places);
  } catch {
    // One unreadable row must not fail the whole Library list.
    try {
      return buildPreview(null, components, places);
    } catch {
      return EMPTY_PREVIEW;
    }
  }
}

/** One language row (spec §4 `TemplateLanguage`). */
export function toTemplateLanguage(
  row: WhatsAppMessageTemplate,
  ctx: PresentCtx,
): TemplateLanguage {
  const uiStatus = uiStatusOf(row);
  const status = row.status.toUpperCase();
  const canManage = ctx.viewer.canManage;

  let canEdit: TemplateLanguage['canEdit'] = { ok: true };
  if (!canManage) canEdit = { ok: false, reason: 'NO_ACCESS' };
  // The type the row reports (typeOf): a row with neither a stored type nor a
  // spec reads as OTHER, so it must not be editable either.
  else if (typeOf(row) === 'OTHER') {
    canEdit = { ok: false, reason: 'OTHER_TYPE' };
  } else if (IN_REVIEW_STATUSES.includes(status)) {
    canEdit = { ok: false, reason: 'IN_REVIEW' };
  } else if (status === 'PENDING_DELETION') {
    canEdit = { ok: false, reason: 'DELETING' };
  }

  let canDelete: TemplateLanguage['canDelete'] = { ok: true };
  if (!canManage) canDelete = { ok: false, reason: 'NO_ACCESS' };
  else if (status === 'DISABLED') canDelete = { ok: false, reason: 'DISABLED' };

  return {
    id: row.id,
    language: row.language,
    // Ruling: the code; the frontend's table makes "English (US)" of it.
    languageLabel: row.language,
    status: row.status,
    uiStatus,
    quality: toQuality(row.qualityScore, uiStatus),
    metaTemplateId: metaIdOf(row, uiStatus),
    category: row.category,
    requestedCategory: categoryOrNull(row.requestedCategory),
    rejection:
      status === 'REJECTED'
        ? {
            reason: row.rejectionInfo?.reason ?? null,
            label: rejectionLabel(row.rejectionReason),
            recommendation: row.rejectionInfo?.recommendation ?? null,
          }
        : null,
    pausedUntil: iso(row.pausedUntil),
    pauseReason: row.pauseReason ?? null,
    disabledAt: iso(row.disabledAt),
    submittedAt: iso(row.submittedAt),
    lastEditedAt: iso(row.lastEditedAt),
    lastEditedBy: userOf(ctx, row.lastEditedByUserId),
    lastSentAt: iso(row.lastSentAt),
    lastSentBy: userOf(ctx, row.lastSentByUserId),
    canEdit,
    canDelete,
    // Spec §3.2: only APPROVED is sendable (BE-3 refuses the rest with
    // TEMPLATE_NOT_SENDABLE), so REINSTATED / UNARCHIVED are not offered Send.
    canSend: isSendableStatus(status),
  };
}

/** One language with its detail, History and edit allowance (spec §4). */
export function toLanguageDetail(
  row: WhatsAppMessageTemplate,
  ctx: PresentCtx,
  extra: { events: TemplateEvent[]; editTimes: Date[] },
): TemplateLanguageDetail {
  const origin = row.origin;
  const submitError = row.lastSubmitError;
  return {
    ...toTemplateLanguage(row, ctx),
    type: typeOf(row),
    parameterFormat: row.parameterFormat ?? null,
    spec: row.spec ?? null,
    components: Array.isArray(row.components) ? row.components : [],
    ttlSeconds: row.ttlSeconds ?? null,
    // `inboxItemId` stays on the server.
    origin: origin
      ? {
          kind: origin.kind,
          threadKey: origin.threadKey,
          contactName: origin.contactName,
        }
      : null,
    lastSubmitError: submitError
      ? {
          code: submitError.code,
          message: submitError.message,
          at: submitError.at,
        }
      : null,
    editQuota:
      row.status.toUpperCase() === 'APPROVED'
        ? computeEditQuota(extra.editTimes, ctx.now)
        : null,
    history: historyOf(row, extra.events, ctx.users, ctx.timeZone, ctx.now),
    insights: null,
    draftVersion: row.draftVersion,
  };
}

/**
 * The group a row belongs to: (`wabaId`, `name`). A draft with no name yet is
 * a group of its own (ruling: `~` is outside Meta's name charset).
 */
export function groupKeyOf(
  row: Pick<WhatsAppMessageTemplate, 'id' | 'wabaId' | 'name'>,
): string {
  return row.name === ''
    ? `${row.wabaId}:~${row.id}`
    : `${row.wabaId}:${row.name}`;
}

/** Group order: earliest created first; tie: id. */
export function byCreated(
  a: WhatsAppMessageTemplate,
  b: WhatsAppMessageTemplate,
): number {
  return (
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/**
 * The listed rows in groups, each primary first (earliest created; tie: id),
 * then by creation. DELETED and PENDING_DELETION rows are dropped.
 */
export function groupRows(
  rows: WhatsAppMessageTemplate[],
): WhatsAppMessageTemplate[][] {
  const groups = new Map<string, WhatsAppMessageTemplate[]>();
  for (const row of rows) {
    if (toUiStatus(row.status) === 'hidden') continue;
    const key = groupKeyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()].map((g) => g.sort(byCreated));
}

/** One Library card / table row (spec §4 `TemplateGroupSummary`). */
export function toGroupSummary(
  group: WhatsAppMessageTemplate[],
  ctx: PresentCtx,
): TemplateGroupSummary {
  const rows = [...group].sort(byCreated);
  const primary = rows[0];
  const uiStatus = uiStatusOf(primary);
  const lastEdited = Math.max(
    ...rows.map((r) => (r.lastEditedAt ?? r.updatedAt).getTime()),
  );
  return {
    key: groupKeyOf(primary),
    primaryId: primary.id,
    wabaId: primary.wabaId,
    name: primary.name,
    title: primary.title ?? rows.find((r) => r.title)?.title ?? null,
    category: primary.category,
    type: typeOf(primary),
    uiStatus,
    quality: toQuality(primary.qualityScore, uiStatus),
    languages: rows.map((r) => ({
      id: r.id,
      language: r.language,
      uiStatus: uiStatusOf(r),
    })),
    preview: previewOf(primary, ctx.places),
    lastEditedAt: new Date(lastEdited).toISOString(),
    createdAt: primary.createdAt.toISOString(),
    insights7d: null,
    metaTemplateId: metaIdOf(primary, uiStatus),
  };
}
