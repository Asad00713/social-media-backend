import type { WhatsAppTemplateComponent } from '../../drizzle/schema/whatsapp-templates.schema';
import { WHATSAPP_INGEST_FIELDS } from './whatsapp-coexistence-webhook.util';

export interface MappedMetaTemplate {
  /** Always `String(id)` (spec 2.2). */
  metaTemplateId: string;
  name: string;
  /** Normalised: `en-US` -> `en_US`. */
  language: string;
  /** UPPERCASE. */
  category: string;
  /** UPPERCASE. */
  status: string;
  subCategory: string | null;
  parameterFormat: 'POSITIONAL' | 'NAMED' | null;
  components: WhatsAppTemplateComponent[];
  /** GREEN | YELLOW | RED | UNKNOWN, from `quality_score.score`. */
  qualityScore: string | null;
  /** `quality_score.date` (unix seconds). */
  qualityAt: Date | null;
  /** `rejected_reason`, verbatim (`NONE` included; the caller resolves it). */
  rejectedReason: string | null;
  /** `message_send_ttl_seconds`. */
  ttlSeconds: number | null;
  /** UPPERCASE. */
  previousCategory: string | null;
}

const upper = (v: unknown): string =>
  typeof v === 'string' ? v.trim().toUpperCase() : '';

const textOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

function finiteOrNull(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** `quality_score` is `{ score, date }` on GET; tolerate a bare string too. */
function qualityOf(raw: unknown): { score: string | null; at: Date | null } {
  if (typeof raw === 'string') return { score: upper(raw) || null, at: null };
  if (!raw || typeof raw !== 'object') return { score: null, at: null };
  const q = raw as { score?: unknown; date?: unknown };
  const seconds = finiteOrNull(q.date);
  return {
    score: upper(q.score) || null,
    at: seconds === null ? null : new Date(seconds * 1000),
  };
}

export interface ParsedTemplateEvent {
  wabaId: string;
  metaTemplateId: string;
  name: string;
  /** Normalised: `en-US` -> `en_US`. */
  language: string;
  /** UPPERCASE. */
  status: string;
  /** UPPERCASE. */
  category?: string;
  reason?: string | null;
  /** `other_info.title`, UPPERCASE (FIRST_PAUSE, SECOND_PAUSE, ...). */
  otherInfoTitle?: string;
  /** `disable_info.disable_date`, unix seconds. */
  disableDate?: number;
  rejectionInfo?: { reason: string; recommendation: string | null };
}

export interface ParsedQualityEvent {
  wabaId: string;
  metaTemplateId: string;
  name: string;
  language: string;
  /** UPPERCASE; null when Meta sent none. */
  previous: string | null;
  /** UPPERCASE: GREEN | YELLOW | RED | UNKNOWN. */
  next: string;
}

export type ParsedCategoryEvent =
  | {
      kind: 'impending';
      wabaId: string;
      metaTemplateId: string;
      name: string;
      language: string;
      /** UPPERCASE: the category Meta will move it to. */
      correctCategory: string;
      /** When the move takes effect (`category_update_timestamp`). */
      at: Date;
    }
  | {
      kind: 'completed';
      wabaId: string;
      metaTemplateId: string;
      name: string;
      language: string;
      /** UPPERCASE. */
      previousCategory: string;
      /** UPPERCASE. */
      newCategory: string;
    };

export interface ParsedComponentsEvent {
  wabaId: string;
  metaTemplateId: string;
  name: string;
  language: string;
  body: string | null;
  header: string | null;
  footer: string | null;
  buttons:
    | { type: string; text: string; url?: string; phoneNumber?: string }[]
    | null;
}

/** Every template change one webhook delivery carries, by kind. */
export interface TemplateWebhookBatch {
  status: ParsedTemplateEvent[];
  quality: ParsedQualityEvent[];
  category: ParsedCategoryEvent[];
  components: ParsedComponentsEvent[];
}

type Obj = Record<string, any>;

const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const str = (v: unknown): string | null =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null;

/**
 * The (WABA, change) pairs of a WhatsApp Business Account delivery. `wabaId`
 * is null when the entry has no id: a template change needs it, a message
 * change does not.
 */
function changesOf(payload: unknown): { wabaId: string | null; change: Obj }[] {
  const out: { wabaId: string | null; change: Obj }[] = [];
  if (!isObj(payload) || payload.object !== 'whatsapp_business_account') {
    return out;
  }
  const entries: unknown[] = Array.isArray(payload.entry) ? payload.entry : [];
  for (const entry of entries) {
    if (!isObj(entry)) continue;
    const wabaId =
      entry.id == null || entry.id === '' ? null : String(entry.id);
    const changes: unknown[] = Array.isArray(entry.changes)
      ? entry.changes
      : [];
    for (const change of changes) {
      if (isObj(change)) out.push({ wabaId, change });
    }
  }
  return out;
}

/** The template keys every template webhook carries; null when it has no id. */
function templateKeys(
  wabaId: string,
  v: Obj,
): {
  wabaId: string;
  metaTemplateId: string;
  name: string;
  language: string;
} | null {
  const id = str(v.message_template_id);
  if (!id) return null;
  return {
    wabaId,
    metaTemplateId: id,
    name: String(v.message_template_name ?? ''),
    language: String(v.message_template_language ?? '').replace(/-/g, '_'),
  };
}

function parseStatus(wabaId: string, v: Obj): ParsedTemplateEvent | null {
  const keys = templateKeys(wabaId, v);
  const status = upper(v.event);
  if (!keys || !status) return null;
  const e: ParsedTemplateEvent = { ...keys, status };
  const category = upper(v.message_template_category);
  if (category) e.category = category;
  if (v.reason !== undefined) {
    e.reason = v.reason === null ? null : String(v.reason);
  }
  const title = isObj(v.other_info) ? upper(v.other_info.title) : '';
  if (title) e.otherInfoTitle = title;
  const disableDate = isObj(v.disable_info)
    ? finiteOrNull(v.disable_info.disable_date)
    : null;
  if (disableDate !== null) e.disableDate = disableDate;
  const rejection = isObj(v.rejection_info) ? v.rejection_info : null;
  const rejectionText = rejection ? textOrNull(rejection.reason) : null;
  if (rejection && rejectionText) {
    e.rejectionInfo = {
      reason: rejectionText,
      recommendation: textOrNull(rejection.recommendation),
    };
  }
  return e;
}

function parseQuality(wabaId: string, v: Obj): ParsedQualityEvent | null {
  const keys = templateKeys(wabaId, v);
  const next = upper(v.new_quality_score);
  if (!keys || !next) return null;
  return { ...keys, previous: upper(v.previous_quality_score) || null, next };
}

/** `correct_category` = impending (24 h ahead); `previous_category` = done. */
function parseCategory(wabaId: string, v: Obj): ParsedCategoryEvent | null {
  const keys = templateKeys(wabaId, v);
  if (!keys) return null;
  const correct = upper(v.correct_category);
  if (correct) {
    const seconds = finiteOrNull(v.category_update_timestamp);
    // No date, no pending move to show: skipped like a row without its id.
    if (seconds === null) return null;
    return {
      kind: 'impending',
      ...keys,
      correctCategory: correct,
      at: new Date(seconds * 1000),
    };
  }
  const previous = upper(v.previous_category);
  const next = upper(v.new_category);
  if (!previous || !next) return null;
  return {
    kind: 'completed',
    ...keys,
    previousCategory: previous,
    newCategory: next,
  };
}

function parseComponentsUpdate(
  wabaId: string,
  v: Obj,
): ParsedComponentsEvent | null {
  const keys = templateKeys(wabaId, v);
  if (!keys) return null;
  const rawButtons: unknown = v.message_template_buttons;
  const buttons = Array.isArray(rawButtons)
    ? rawButtons.filter(isObj).map((b) => {
        const button: {
          type: string;
          text: string;
          url?: string;
          phoneNumber?: string;
        } = {
          type: upper(b.message_template_button_type ?? b.type),
          text: String(b.message_template_button_text ?? b.text ?? ''),
        };
        const url = str(b.message_template_button_url ?? b.url);
        if (url) button.url = url;
        const phone = str(
          b.message_template_button_phone_number ?? b.phone_number,
        );
        if (phone) button.phoneNumber = phone;
        return button;
      })
    : null;
  return {
    ...keys,
    body: str(v.message_template_element),
    header: str(v.message_template_title),
    footer: str(v.message_template_footer),
    buttons,
  };
}

/**
 * Flatten every template webhook field of one delivery (spec 5.12): one
 * payload may carry several fields, so all four are read.
 *
 * Deliberately separate from `parseWhatsAppMessages`: that parser feeds inbox
 * ingest and the Maestro bridge, and both filter on `field === 'messages'`.
 * Widening it would put template payloads through message code paths.
 */
export function parseWhatsAppTemplateWebhook(
  payload: unknown,
): TemplateWebhookBatch {
  const batch: TemplateWebhookBatch = {
    status: [],
    quality: [],
    category: [],
    components: [],
  };
  for (const { wabaId, change } of changesOf(payload)) {
    const v: unknown = change.value;
    if (wabaId === null || !isObj(v)) continue;
    switch (change.field) {
      case 'message_template_status_update': {
        const e = parseStatus(wabaId, v);
        if (e) batch.status.push(e);
        break;
      }
      case 'message_template_quality_update': {
        const e = parseQuality(wabaId, v);
        if (e) batch.quality.push(e);
        break;
      }
      case 'template_category_update': {
        const e = parseCategory(wabaId, v);
        if (e) batch.category.push(e);
        break;
      }
      case 'message_template_components_update': {
        const e = parseComponentsUpdate(wabaId, v);
        if (e) batch.components.push(e);
        break;
      }
      default:
        break;
    }
  }
  return batch;
}

/** Whether the delivery has a `messages` change (inbound messages, statuses). */
export function hasMessagesField(payload: unknown): boolean {
  return changesOf(payload).some(({ change }) => change.field === 'messages');
}

/**
 * Whether the delivery has a change the inbox ingests: a `messages` change or
 * one of the coexistence fields (echoes, history, contacts, account updates).
 * Template fields are not ingestable; they have their own handlers.
 */
export function hasIngestableField(payload: unknown): boolean {
  return changesOf(payload).some(({ change }) =>
    (WHATSAPP_INGEST_FIELDS as readonly unknown[]).includes(change.field),
  );
}

/**
 * Normalize one row of `GET /<waba>/message_templates` into our column shape.
 * Enums are read case-insensitively and stored UPPERCASE, languages use `_`,
 * ids are strings (spec 2.2). A field Meta omits maps to `null`.
 */
export function mapMetaTemplateRow(row: any): MappedMetaTemplate {
  const quality = qualityOf(row?.quality_score);
  const format = upper(row?.parameter_format);
  const previous = upper(row?.previous_category);
  return {
    metaTemplateId: row?.id == null ? '' : String(row.id),
    name: String(row?.name ?? ''),
    language: String(row?.language ?? '').replace(/-/g, '_'),
    category: upper(row?.category),
    status: upper(row?.status),
    subCategory: textOrNull(row?.sub_category),
    parameterFormat:
      format === 'POSITIONAL' || format === 'NAMED' ? format : null,
    components: Array.isArray(row?.components) ? row.components : [],
    qualityScore: quality.score,
    qualityAt: quality.at,
    rejectedReason: textOrNull(row?.rejected_reason),
    ttlSeconds: finiteOrNull(row?.message_send_ttl_seconds),
    previousCategory: previous || null,
  };
}
