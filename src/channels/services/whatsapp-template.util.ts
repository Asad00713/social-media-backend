import type { WhatsAppTemplateComponent } from '../../drizzle/schema/whatsapp-templates.schema';

export interface ParsedTemplateEvent {
  wabaId: string;
  metaTemplateId: string;
  name: string;
  language: string;
  status: string;
  category?: string;
  reason?: string | null;
}

/**
 * Flatten `message_template_status_update` webhooks into status rows.
 *
 * Deliberately separate from `parseWhatsAppMessages`: that parser feeds inbox
 * ingest and the Maestro bridge, and both filter on `field === 'messages'`.
 * Widening it would put template payloads through message code paths.
 */
export function parseWhatsAppTemplateEvents(
  payload: any,
): ParsedTemplateEvent[] {
  const out: ParsedTemplateEvent[] = [];
  if (payload?.object !== 'whatsapp_business_account') return out;
  for (const entry of payload?.entry ?? []) {
    const wabaId = entry?.id;
    if (!wabaId) continue;
    for (const change of entry?.changes ?? []) {
      if (change?.field !== 'message_template_status_update') continue;
      const v = change.value ?? {};
      if (!v?.message_template_id || !v?.event) continue;
      out.push({
        wabaId: String(wabaId),
        metaTemplateId: String(v.message_template_id),
        name: String(v.message_template_name ?? ''),
        language: String(v.message_template_language ?? ''),
        status: String(v.event),
        category: v.message_template_category
          ? String(v.message_template_category)
          : undefined,
        reason: v.reason === undefined ? undefined : v.reason,
      });
    }
  }
  return out;
}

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
