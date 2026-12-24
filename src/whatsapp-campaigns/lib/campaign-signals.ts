// What a WhatsApp webhook tells campaigns: receipts, replies, people who
// turned offers off, and a new daily limit. Pure; drops what it can't read.

import {
  parseWhatsAppMessages,
  parseWhatsAppStatuses,
  type ParsedWhatsAppStatus,
} from '../../channels/services/whatsapp-webhook.util';

export interface InboundReply {
  phoneNumberId: string;
  /** Meta's id of the person: digits, or a business-scoped id. */
  from: string;
  messageId: string;
  /** The message it answers, when the person chose one. */
  answersId: string | null;
  text: string;
  at: Date;
}

export interface OfferPreference {
  wabaId: string;
  waId: string;
  wants: 'stop' | 'resume';
  at: Date;
}

export interface AccountLimit {
  wabaId: string;
  perDay: number | null;
  isUnlimited: boolean;
}

export interface CampaignSignals {
  receipts: ParsedWhatsAppStatus[];
  replies: InboundReply[];
  preferences: OfferPreference[];
  limits: AccountLimit[];
}

/** The fields this file reads; the webhook door queues only these. */
const FIELDS = new Set([
  'messages',
  'user_preferences',
  'phone_number_quality_update',
  'business_capability_update',
]);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function changesOf(
  payload: unknown,
): { wabaId: string; field: string; value: Obj }[] {
  const body = obj(payload);
  if (body.object !== 'whatsapp_business_account') return [];
  return list(body.entry).flatMap((e) => {
    const entry = obj(e);
    const id = entry.id;
    const wabaId =
      typeof id === 'string' || typeof id === 'number' ? `${id}` : '';
    return list(entry.changes).flatMap((c) => {
      const { field, value } = obj(c);
      return typeof field === 'string' && FIELDS.has(field)
        ? [{ wabaId, field, value: obj(value) }]
        : [];
    });
  });
}

export const hasCampaignSignals = (payload: unknown): boolean =>
  changesOf(payload).length > 0;

/** `TIER_2K`, `TIER_UNLIMITED`, 2000 or -1. */
export function limitOfTier(
  raw: unknown,
): { perDay: number | null; isUnlimited: boolean } | null {
  if (
    typeof raw === 'number' ||
    (typeof raw === 'string' && /^-?\d+$/.test(raw))
  ) {
    const n = Number(raw);
    if (n === -1) return { perDay: null, isUnlimited: true };
    return n > 0 ? { perDay: n, isUnlimited: false } : null;
  }
  if (typeof raw !== 'string') return null;
  if (raw === 'TIER_UNLIMITED') return { perDay: null, isUnlimited: true };
  const m = /^TIER_(\d+)(K?)$/.exec(raw);
  return m
    ? { perDay: Number(m[1]) * (m[2] ? 1000 : 1), isUnlimited: false }
    : null;
}

export function readCampaignSignals(payload: unknown): CampaignSignals {
  const preferences: OfferPreference[] = [];
  const limits: AccountLimit[] = [];
  for (const { wabaId, field, value } of changesOf(payload)) {
    if (wabaId === '') continue;
    if (field === 'user_preferences') {
      for (const p of list(value.user_preferences).map(obj)) {
        if (p.category !== 'marketing_messages') continue;
        if (p.value !== 'stop' && p.value !== 'resume') continue;
        // Without a phone there is nobody of ours to match.
        if (typeof p.wa_id !== 'string' || !/^\d+$/.test(p.wa_id)) continue;
        const seconds = Number(p.timestamp);
        preferences.push({
          wabaId,
          waId: p.wa_id,
          wants: p.value,
          at: seconds > 0 ? new Date(seconds * 1000) : new Date(),
        });
      }
    } else if (field !== 'messages') {
      const limit =
        limitOfTier(value.max_daily_conversations_per_business) ??
        limitOfTier(value.current_limit);
      if (limit) limits.push({ wabaId, ...limit });
    }
  }
  return {
    receipts: parseWhatsAppStatuses(payload),
    replies: parseWhatsAppMessages(payload).flatMap((m) =>
      m.fromWaId && m.messageId
        ? [
            {
              phoneNumberId: m.phoneNumberId,
              from: m.fromWaId,
              messageId: m.messageId,
              answersId: m.parentMessageId ?? null,
              text: m.text,
              at: m.timestamp,
            },
          ]
        : [],
    ),
    preferences,
    limits,
  };
}

/**
 * What makes one delivery itself, for the replay key. One message has several
 * receipts, so the status is part of it. A limit has no id and may return to
 * an earlier value, so a delivery with one is never taken for a replay.
 */
export function campaignSignalKeys(payload: unknown): string[] {
  const s = readCampaignSignals(payload);
  if (s.limits.length > 0) return [];
  return [
    ...s.receipts.map((r) => `${r.messageId}:${r.status}`),
    ...s.replies.map((r) => `${r.messageId}:reply`),
    ...s.preferences.map(
      (p) => `${p.wabaId}:${p.waId}:${p.wants}:${p.at.getTime()}`,
    ),
  ];
}
