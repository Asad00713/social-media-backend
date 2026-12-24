import { Injectable, Logger } from '@nestjs/common';
import {
  metaGraphErrorFrom,
  metaNetworkError,
  whatsappGraphBase,
} from './meta-graph';
import type { ContactCard, SharedLocation } from '../../inbox/lib/dm-card';
import { splitContactName } from '../../inbox/lib/dm-card';

/** The number already has two-step verification on, and our PIN is not its PIN. */
export const WA_ERROR_PIN_MISMATCH = 133005;

/**
 * Cap on `listMessageTemplates` pages (at `limit=100` each). Guards against a
 * malformed `paging.next` cursor spinning forever. If a WABA genuinely has
 * more templates than this covers, `listMessageTemplates` throws rather than
 * silently returning a truncated (and therefore misleading) list.
 */
export const MAX_TEMPLATE_PAGES = 20;

/**
 * Every field the template mirror reads (spec 5.8). One unknown field fails the
 * whole Graph call, so each must be verified live; on a Graph error 100
 * "nonexisting field" the caller retries once with `TEMPLATE_LIST_FIELDS_PHASE1`.
 */
export const TEMPLATE_LIST_FIELDS =
  'id,name,language,status,category,sub_category,parameter_format,components,quality_score,rejected_reason,message_send_ttl_seconds,previous_category';

/** The fields the mirror read before the templates module: the safe fallback. */
export const TEMPLATE_LIST_FIELDS_PHASE1 =
  'id,name,language,category,status,components';

const TEMPLATE_LIST_SUMMARY =
  'summary=total_count,message_template_count,message_template_limit';

/** A campaign send with no answer by then may still arrive: it is checked. */
const CAMPAIGN_CALL_TIMEOUT_MS = 30_000;

export interface CampaignTemplateSend {
  /** Digits only. */
  to: string;
  name: string;
  language: string;
  components: Record<string, unknown>[];
  /** Marketing goes through Meta's Marketing Messages API. */
  isMarketing: boolean;
  /** Comes back on every receipt of this message. */
  tag?: string;
}

/** Hard cap on one `smb_app_data` call; under the 5-min sync claim stale window. */
const SMB_APP_DATA_TIMEOUT_MS = 60_000;

/**
 * Meta's raw words for a number's health. `limitFieldSupported` is false when
 * Meta rejected the limit field (code 100), so "unknown" is not read as "none".
 */
export interface RawMessagingHealth {
  qualityRating: string | null;
  messagingLimit: string | null;
  limitFieldSupported: boolean;
}

// Moved to ./meta-graph; re-exported so existing importers compile unchanged.
export { WhatsAppApiError } from './meta-graph';

@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);

  /** `fetch` whose transport failures (DNS, reset, timeout) become a NETWORK MetaGraphError. */
  private async graphFetch(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (err) {
      throw metaNetworkError(err);
    }
  }

  private async graphJson(res: Response): Promise<any> {
    return res.json().catch(() => ({}));
  }

  /**
   * Send a plain text message. Only valid inside the 24h customer window.
   * `contextMessageId` makes it a reply that quotes that message.
   */
  async sendText(
    accessToken: string,
    phoneNumberId: string,
    toWaId: string,
    text: string,
    contextMessageId?: string,
  ): Promise<{ messageId: string }> {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: toWaId,
          type: 'text',
          text: { body: text, preview_url: false },
          ...(contextMessageId
            ? { context: { message_id: contextMessageId } }
            : {}),
        }),
      },
    );
    const data = await this.graphJson(res);
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `WhatsApp send failed (${res.status})`,
      );
    }
    return { messageId: data?.messages?.[0]?.id ?? '' };
  }

  /**
   * POST one message to `/<phone-number-id>/messages`. `contextMessageId`
   * makes it a reply that quotes that message (valid on every message type:
   * https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages).
   */
  private async sendMessage(
    accessToken: string,
    phoneNumberId: string,
    toWaId: string,
    message: Record<string, unknown>,
    failure: string,
    contextMessageId?: string,
  ): Promise<{ messageId: string }> {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: toWaId,
          ...message,
          ...(contextMessageId
            ? { context: { message_id: contextMessageId } }
            : {}),
        }),
      },
    );
    const data = (await this.graphJson(res)) as {
      messages?: Array<{ id?: string }>;
    } | null;
    if (!res.ok) {
      throw metaGraphErrorFrom(res.status, data, `${failure} (${res.status})`);
    }
    return { messageId: data?.messages?.[0]?.id ?? '' };
  }

  /**
   * React to a message the customer sent (`type: "reaction"`), replacing the
   * reaction we had on it; an empty `emoji` removes ours. A reaction raises
   * only a `sent` status, and one to a message over 30 days old fails later
   * by webhook (131009), not here.
   * https://developers.facebook.com/docs/whatsapp/cloud-api/messages/reaction-messages
   */
  async sendReaction(
    accessToken: string,
    phoneNumberId: string,
    toWaId: string,
    messageId: string,
    emoji: string,
  ): Promise<{ messageId: string }> {
    return this.sendMessage(
      accessToken,
      phoneNumberId,
      toWaId,
      { type: 'reaction', reaction: { message_id: messageId, emoji } },
      'WhatsApp reaction failed',
    );
  }

  /**
   * Send a contact card (`type: "contacts"`). `formatted_name` is the one
   * required name field; no `wa_id`, so WhatsApp shows the card's own buttons
   * for a number it cannot match.
   * https://developers.facebook.com/docs/whatsapp/cloud-api/messages/contacts-messages
   */
  async sendContacts(
    accessToken: string,
    phoneNumberId: string,
    toWaId: string,
    contact: ContactCard,
    contextMessageId?: string,
  ): Promise<{ messageId: string }> {
    const { first } = splitContactName(contact.name);
    return this.sendMessage(
      accessToken,
      phoneNumberId,
      toWaId,
      {
        type: 'contacts',
        contacts: [
          {
            name: { formatted_name: contact.name, first_name: first },
            phones: contact.phones.map((phone) => ({ phone, type: 'CELL' })),
            ...(contact.emails.length > 0
              ? {
                  emails: contact.emails.map((email) => ({
                    email,
                    type: 'WORK',
                  })),
                }
              : {}),
          },
        ],
      },
      'WhatsApp contact send failed',
      contextMessageId,
    );
  }

  /**
   * Send a location pin (`type: "location"`); name and address are optional.
   * https://developers.facebook.com/docs/whatsapp/cloud-api/messages/location-messages
   */
  async sendLocation(
    accessToken: string,
    phoneNumberId: string,
    toWaId: string,
    location: SharedLocation,
    contextMessageId?: string,
  ): Promise<{ messageId: string }> {
    return this.sendMessage(
      accessToken,
      phoneNumberId,
      toWaId,
      {
        type: 'location',
        location: {
          latitude: location.latitude,
          longitude: location.longitude,
          ...(location.name ? { name: location.name } : {}),
          ...(location.address ? { address: location.address } : {}),
        },
      },
      'WhatsApp location send failed',
      contextMessageId,
    );
  }

  /** Mark an inbound message read (blue ticks). Best-effort. */
  async markRead(
    accessToken: string,
    phoneNumberId: string,
    messageId: string,
  ): Promise<void> {
    try {
      await this.graphFetch(
        `${whatsappGraphBase()}/${phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            status: 'read',
            message_id: messageId,
          }),
        },
      );
    } catch (err) {
      this.logger.warn(`markRead failed: ${(err as Error).message}`);
    }
  }

  /**
   * Download a media object by id. Two-step: resolve the (token-gated) URL,
   * then fetch the binary. Used by the inbox ingest to rehost to R2.
   */
  async downloadMedia(
    accessToken: string,
    mediaId: string,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    const metaRes = await this.graphFetch(`${whatsappGraphBase()}/${mediaId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const meta = await this.graphJson(metaRes);
    if (!metaRes.ok || !meta?.url) {
      throw metaGraphErrorFrom(
        metaRes.status,
        meta,
        `WhatsApp media lookup failed (${metaRes.status})`,
      );
    }
    const binRes = await this.graphFetch(meta.url as string, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!binRes.ok) {
      throw metaGraphErrorFrom(
        binRes.status,
        {},
        `WhatsApp media download failed (${binRes.status})`,
      );
    }
    const buffer = Buffer.from(await binRes.arrayBuffer());
    const contentType =
      (meta.mime_type as string) ||
      binRes.headers.get('content-type') ||
      'application/octet-stream';
    return { buffer, contentType };
  }

  /**
   * Subscribe this app to the WABA so inbound message webhooks are delivered.
   * Manual webhook config alone does NOT route a specific WABA's events — the
   * WABA must list the app under subscribed_apps. Throws so the caller can log.
   */
  async subscribeWaba(accessToken: string, wabaId: string): Promise<void> {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${wabaId}/subscribed_apps`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
    const data = await this.graphJson(res);
    if (!res.ok || data?.success === false) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `WABA subscribe failed (${res.status})`,
      );
    }
  }

  /**
   * Exchange the short-lived Embedded Signup code (valid ~30s) for a
   * customer-scoped business access token. Tech Provider server-to-server call.
   */
  async exchangeCodeForBusinessToken(
    code: string,
  ): Promise<{ accessToken: string; expiresIn: number | null }> {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      throw new Error('META_APP_ID / META_APP_SECRET are not configured');
    }
    const url =
      `${whatsappGraphBase()}/oauth/access_token` +
      `?client_id=${encodeURIComponent(appId)}` +
      `&client_secret=${encodeURIComponent(appSecret)}` +
      `&code=${encodeURIComponent(code)}`;
    const res = await this.graphFetch(url);
    const data = await this.graphJson(res);
    if (!res.ok || !data?.access_token) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `Code exchange failed (${res.status})`,
      );
    }
    return {
      accessToken: data.access_token as string,
      expiresIn: typeof data.expires_in === 'number' ? data.expires_in : null,
    };
  }

  /**
   * WABA ids the customer actually granted us, read back off the business token
   * itself.
   *
   * Embedded Signup is supposed to hand the browser a `WA_EMBEDDED_SIGNUP`
   * message carrying `waba_id`, but that message is delivered by `postMessage`
   * and can simply never arrive (browser policy, extensions, Meta-side quirks) —
   * whereas the token is authoritative about what was granted. Meta lists the
   * most recently onboarded WABA first, so callers want `[0]`.
   */
  async getGrantedWabaIds(accessToken: string): Promise<string[]> {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      throw new Error('META_APP_ID / META_APP_SECRET are not configured');
    }
    const url =
      `${whatsappGraphBase()}/debug_token` +
      `?input_token=${encodeURIComponent(accessToken)}` +
      `&access_token=${encodeURIComponent(`${appId}|${appSecret}`)}`;
    const res = await this.graphFetch(url);
    const data = await this.graphJson(res);
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `Token inspection failed (${res.status})`,
      );
    }
    const scopes = (data?.data?.granular_scopes as any[]) ?? [];
    const managed = scopes.find(
      (s) => s?.scope === 'whatsapp_business_management',
    );
    return ((managed?.target_ids as any[]) ?? []).map((id) => String(id));
  }

  /**
   * Register the customer's business phone number for Cloud API use. `pin` is
   * the 6-digit two-step-verification PIN. If the number is already registered
   * (idempotent re-run) we treat it as success.
   */
  async registerPhoneNumber(
    accessToken: string,
    phoneNumberId: string,
    pin: string,
  ): Promise<void> {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${phoneNumberId}/register`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
      },
    );
    const data = await this.graphJson(res);
    if (res.ok) return;
    const err = metaGraphErrorFrom(
      res.status,
      data,
      `Phone number register failed (${res.status})`,
    );
    if (/already\s+registered/i.test(err.message)) return; // idempotent
    throw err;
  }

  /**
   * List the phone numbers on a WABA — fallback when the Embedded Signup
   * message event omits the phone_number_id, and to read verified_name.
   */
  async getWabaPhoneNumbers(
    accessToken: string,
    wabaId: string,
  ): Promise<
    Array<{
      id: string;
      displayPhoneNumber: string | null;
      verifiedName: string | null;
    }>
  > {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    const data = await this.graphJson(res);
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `WABA phone lookup failed (${res.status})`,
      );
    }
    return ((data?.data as any[]) ?? []).map((p) => ({
      id: String(p.id),
      displayPhoneNumber: p.display_phone_number ?? null,
      verifiedName: p.verified_name ?? null,
    }));
  }

  /**
   * Whether the number is also used in the WhatsApp Business app (coexistence).
   * Read after Embedded Signup when the browser did not tell us which kind of
   * number was connected.
   *
   * `isOnBizApp` is `null` when Meta's answer has no boolean flag: a missing
   * flag is "unknown", not "not on the app". Reading it as false sent a
   * Business-app number to `/register`.
   */
  async getPhoneNumberPlatformInfo(
    accessToken: string,
    phoneNumberId: string,
  ): Promise<{ isOnBizApp: boolean | null; platformType: string | null }> {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${phoneNumberId}?fields=is_on_biz_app,platform_type`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    const data = (await this.graphJson(res)) as {
      is_on_biz_app?: unknown;
      platform_type?: unknown;
    };
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `Phone number platform lookup failed (${res.status})`,
      );
    }
    return {
      isOnBizApp:
        typeof data?.is_on_biz_app === 'boolean' ? data.is_on_biz_app : null,
      platformType:
        typeof data?.platform_type === 'string' ? data.platform_type : null,
    };
  }

  /**
   * The number's quality rating and messaging-limit tier, for the New message
   * screen. `whatsapp_business_manager_messaging_limit` is not exposed on every
   * app/version: Meta answers code 100 ("nonexisting field") then, and we retry
   * once for the rating alone and say the limit is unsupported, so the caller
   * can tell "no limit data" from "no limit".
   */
  async getMessagingHealth(
    accessToken: string,
    phoneNumberId: string,
  ): Promise<RawMessagingHealth> {
    const read = async (fields: string) => {
      const res = await this.graphFetch(
        `${whatsappGraphBase()}/${phoneNumberId}?fields=${fields}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      const data = (await this.graphJson(res)) as {
        quality_rating?: unknown;
        whatsapp_business_manager_messaging_limit?: unknown;
      };
      return { res, data };
    };
    const fail = (res: Response, data: unknown): never => {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `Messaging health lookup failed (${res.status})`,
      );
    };

    let { res, data } = await read(
      'quality_rating,whatsapp_business_manager_messaging_limit',
    );
    let limitFieldSupported = true;
    if (!res.ok) {
      const code = (data as { error?: { code?: unknown } })?.error?.code;
      if (code !== 100) fail(res, data);
      limitFieldSupported = false;
      ({ res, data } = await read('quality_rating'));
      if (!res.ok) fail(res, data);
    }
    return {
      qualityRating:
        typeof data?.quality_rating === 'string' ? data.quality_rating : null,
      messagingLimit:
        limitFieldSupported &&
        typeof data?.whatsapp_business_manager_messaging_limit === 'string'
          ? data.whatsapp_business_manager_messaging_limit
          : null,
      limitFieldSupported,
    };
  }

  /**
   * Ask Meta to send the Business app's contacts (`smb_app_state_sync`) or its
   * chat history (`history`). Each succeeds at most ONCE per onboarding and only
   * within 24 h of it; the data then arrives on webhooks, and `request_id` ties
   * those webhooks back to this call.
   *
   * The call is capped at 60 s so it can never outlive the sync claim's 5-minute
   * stale window (a still-running call whose claim was taken over would be a
   * second call). A timeout surfaces as the usual network-class MetaGraphError
   * (httpStatus 0), which the sync job treats as transient.
   */
  async requestSmbAppData(
    accessToken: string,
    phoneNumberId: string,
    syncType: 'smb_app_state_sync' | 'history',
  ): Promise<{ requestId: string | null }> {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${phoneNumberId}/smb_app_data`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          sync_type: syncType,
        }),
        signal: AbortSignal.timeout(SMB_APP_DATA_TIMEOUT_MS),
      },
    );
    const data = (await this.graphJson(res)) as { request_id?: unknown };
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `smb_app_data ${syncType} request failed (${res.status})`,
      );
    }
    return {
      requestId: typeof data?.request_id === 'string' ? data.request_id : null,
    };
  }

  /**
   * Send a media message by public link (R2 URL). Captions are valid only on
   * image/video/document; `filename` only on document. 24h window applies.
   * `contextMessageId` makes it a reply that quotes that message.
   */
  async sendMedia(
    accessToken: string,
    phoneNumberId: string,
    toWaId: string,
    media: {
      type: 'image' | 'audio' | 'video' | 'document';
      link: string;
      caption?: string;
      filename?: string;
      /** A voice note: shown with the play bubble. Must be mono Ogg/Opus. */
      voice?: boolean;
    },
    contextMessageId?: string,
  ): Promise<{ messageId: string }> {
    const mediaObj: Record<string, unknown> = { link: media.link };
    if (media.voice && media.type === 'audio') mediaObj.voice = true;
    if (media.caption && media.type !== 'audio')
      mediaObj.caption = media.caption;
    if (media.filename && media.type === 'document')
      mediaObj.filename = media.filename;

    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: toWaId,
          type: media.type,
          [media.type]: mediaObj,
          ...(contextMessageId
            ? { context: { message_id: contextMessageId } }
            : {}),
        }),
      },
    );
    const data = await this.graphJson(res);
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `WhatsApp media send failed (${res.status})`,
      );
    }
    return { messageId: data?.messages?.[0]?.id ?? '' };
  }

  /**
   * List every template on a WABA. Meta paginates; follow `paging.next` so a
   * business with more than one page does not silently lose the tail.
   *
   * `summary` is Meta's own count and cap for the WABA, read from the first
   * page only (`null` when Meta omits it).
   */
  async listMessageTemplates(
    accessToken: string,
    wabaId: string,
    opts?: { fields?: string; withSummary?: boolean },
  ): Promise<{
    templates: any[];
    summary: { count: number | null; limit: number | null };
  }> {
    const fields = opts?.fields ?? TEMPLATE_LIST_FIELDS;
    const withSummary = opts?.withSummary ?? true;
    const out: any[] = [];
    const summary: { count: number | null; limit: number | null } = {
      count: null,
      limit: null,
    };
    let url =
      `${whatsappGraphBase()}/${wabaId}/message_templates` +
      `?limit=100&fields=${fields}` +
      (withSummary ? `&${TEMPLATE_LIST_SUMMARY}` : '');
    // Bounded so a malformed paging cursor cannot spin forever. At limit=100
    // this covers up to MAX_TEMPLATE_PAGES * 100 templates in one sync.
    let page = 0;
    for (; page < MAX_TEMPLATE_PAGES && url; page++) {
      const res = await this.graphFetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const data = await this.graphJson(res);
      if (!res.ok) {
        throw metaGraphErrorFrom(
          res.status,
          data,
          `WhatsApp template list failed (${res.status})`,
        );
      }
      if (page === 0) {
        const count = Number(data?.summary?.message_template_count);
        const limit = Number(data?.summary?.message_template_limit);
        summary.count =
          data?.summary?.message_template_count == null ||
          !Number.isFinite(count)
            ? null
            : count;
        summary.limit =
          data?.summary?.message_template_limit == null ||
          !Number.isFinite(limit)
            ? null
            : limit;
      }
      out.push(...(data?.data ?? []));
      url = data?.paging?.next ?? '';
    }
    // If we stopped only because we hit the page cap and Meta still has more
    // pages, `out` is a truncated list that is indistinguishable from a
    // complete one to the caller. Reconciliation treats "absent from the
    // fetched list" as "deleted at Meta" — silently returning a partial list
    // here would prune every template past the cap on the next sync. Throw
    // instead so the caller's per-channel error handling skips this sync and
    // leaves the mirror untouched; a stale mirror beats a destroyed one.
    if (page >= MAX_TEMPLATE_PAGES && url) {
      throw new Error(
        `WhatsApp template list for WABA ${wabaId} exceeded ${MAX_TEMPLATE_PAGES} pages ` +
          `(more than ${MAX_TEMPLATE_PAGES * 100} templates) with more pages remaining; ` +
          `aborting to avoid treating a truncated list as complete`,
      );
    }
    return { templates: out, summary };
  }

  /** The WABA's own name (`GET /{waba}?fields=name`); `null` when Meta has none. */
  async getWabaName(
    accessToken: string,
    wabaId: string,
  ): Promise<string | null> {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${wabaId}?fields=name`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    const data = await this.graphJson(res);
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `WABA name lookup failed (${res.status})`,
      );
    }
    return typeof data?.name === 'string' && data.name ? data.name : null;
  }

  /**
   * Delete a template at Meta. Permanent — there is no recycle bin. Deleting
   * by name removes every language variant, so pass `hsm_id` to scope the
   * delete to the one row the user actually chose.
   */
  async deleteMessageTemplate(
    accessToken: string,
    wabaId: string,
    name: string,
    metaTemplateId: string,
  ): Promise<void> {
    const url =
      `${whatsappGraphBase()}/${wabaId}/message_templates` +
      `?name=${encodeURIComponent(name)}` +
      `&hsm_id=${encodeURIComponent(metaTemplateId)}`;
    const res = await this.graphFetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await this.graphJson(res);
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `WhatsApp template delete failed (${res.status})`,
      );
    }
  }

  /**
   * Send an approved template. Unlike `sendText`, this is valid *outside* the
   * 24-hour customer window — that is the whole point of templates.
   */
  async sendTemplate(
    accessToken: string,
    phoneNumberId: string,
    toWaId: string,
    name: string,
    language: string,
    components?: Array<Record<string, any>>,
  ): Promise<{ messageId: string; waId: string | null }> {
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: toWaId,
          type: 'template',
          template: {
            name,
            language: { code: language },
            ...(components?.length ? { components } : {}),
          },
        }),
      },
    );
    const data = (await this.graphJson(res)) as {
      contacts?: Array<{ wa_id?: unknown }>;
      messages?: Array<{ id?: string }>;
    } | null;
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `WhatsApp template send failed (${res.status})`,
      );
    }
    // Meta answers with the number's canonical wa_id, which can differ from the
    // digits we typed (Brazil/Mexico/Argentina mobile prefixes). Only a plain
    // digit string is trusted.
    const rawWaId = data?.contacts?.[0]?.wa_id;
    const waId =
      typeof rawWaId === 'string' && /^\d+$/.test(rawWaId) ? rawWaId : null;
    return { messageId: data?.messages?.[0]?.id ?? '', waId };
  }

  /**
   * One message of a campaign. `messageId` is null when Meta said yes without
   * an id (or its answer was cut off): the caller waits for the receipt.
   */
  async sendCampaignTemplate(
    accessToken: string,
    phoneNumberId: string,
    i: CampaignTemplateSend,
  ): Promise<{
    messageId: string | null;
    waId: string | null;
    isHeld: boolean;
  }> {
    const edge = i.isMarketing ? 'marketing_messages' : 'messages';
    const res = await this.graphFetch(
      `${whatsappGraphBase()}/${phoneNumberId}/${edge}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: i.to,
          type: 'template',
          template: {
            name: i.name,
            language: { code: i.language },
            ...(i.components.length ? { components: i.components } : {}),
          },
          ...(i.tag ? { biz_opaque_callback_data: i.tag } : {}),
        }),
        signal: AbortSignal.timeout(CAMPAIGN_CALL_TIMEOUT_MS),
      },
    );
    const data = (await this.graphJson(res)) as {
      contacts?: { wa_id?: unknown }[];
      messages?: { id?: unknown; message_status?: unknown }[];
    } | null;
    if (!res.ok) {
      throw metaGraphErrorFrom(
        res.status,
        data,
        `WhatsApp campaign send failed (${res.status})`,
      );
    }
    const waId = data?.contacts?.[0]?.wa_id;
    const message = data?.messages?.[0];
    return {
      messageId:
        typeof message?.id === 'string' && message.id ? message.id : null,
      waId: typeof waId === 'string' && /^\d+$/.test(waId) ? waId : null,
      isHeld: message?.message_status === 'held_for_quality_assessment',
    };
  }

  /**
   * The business portfolio that owns the account (accounts of one portfolio
   * share its daily limit), and whether a payment method is on it. Each is
   * null when Meta doesn't tell this app.
   */
  async getWabaOwner(
    accessToken: string,
    wabaId: string,
  ): Promise<{ businessId: string | null; hasFunding: boolean | null }> {
    // Apart: one field this app may not read fails the whole call.
    const read = async (field: string): Promise<unknown> => {
      try {
        const res = await this.graphFetch(
          `${whatsappGraphBase()}/${wabaId}?fields=${field}`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(CAMPAIGN_CALL_TIMEOUT_MS),
          },
        );
        const data = (await this.graphJson(res)) as Record<string, unknown>;
        return res.ok ? data?.[field] : undefined;
      } catch {
        return undefined;
      }
    };
    const [owner, funding] = await Promise.all([
      read('owner_business_info'),
      read('primary_funding_id'),
    ]);
    const id = (owner as { id?: unknown } | undefined)?.id;
    return {
      businessId: typeof id === 'string' && id ? id : null,
      // A missing field reads the same as "none", so only a yes is trusted.
      hasFunding:
        typeof funding === 'string' && funding !== '' && funding !== '0'
          ? true
          : null,
    };
  }

  /**
   * Link clicks of one template between two moments, or null when Meta has
   * none to tell (insights are off, or the region has no click data).
   */
  async getTemplateClicks(
    accessToken: string,
    wabaId: string,
    i: { metaTemplateId: string; from: Date; to: Date },
  ): Promise<number | null> {
    const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
    const query = new URLSearchParams({
      start: String(seconds(i.from)),
      end: String(seconds(i.to)),
      granularity: 'DAILY',
      metric_types: '["CLICKED"]',
      template_ids: `[${i.metaTemplateId}]`,
    });
    const read = async (product: string): Promise<number | null> => {
      const res = await this.graphFetch(
        `${whatsappGraphBase()}/${wabaId}/template_analytics?${query.toString()}&product_type=${product}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(CAMPAIGN_CALL_TIMEOUT_MS),
        },
      );
      const data = (await this.graphJson(res)) as {
        data?: {
          data_points?: { clicked?: { type?: string; count?: number }[] }[];
        }[];
      };
      if (!res.ok) return null;
      const clicked = (data.data ?? [])
        .flatMap((d) => d.data_points ?? [])
        .flatMap((p) => p.clicked ?? [])
        // Quick replies are answers, not link clicks.
        .filter((c) => c.type?.startsWith('url_button'));
      return clicked.length === 0
        ? null
        : clicked
            .filter((c) => c.type === 'url_button')
            .reduce((n, c) => n + (c.count ?? 0), 0);
    };
    const found = await Promise.all(
      ['CLOUD_API', 'MARKETING_MESSAGES_LITE_API'].map((p) =>
        read(p).catch(() => null),
      ),
    );
    return found.every((n) => n === null)
      ? null
      : found.reduce<number>((sum, n) => sum + (n ?? 0), 0);
  }
}
