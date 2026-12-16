import { Injectable } from '@nestjs/common';
import {
  metaGraphErrorFrom,
  whatsappGraphBase,
} from '../../channels/services/meta-graph';
import { MetaNoAnswerError } from '../lib/meta-write-error';
import type { MetaCreateBody } from '../spec/whatsapp-template-spec';

/**
 * Every Graph call the template feature makes that `WhatsAppService` does not
 * already own: create / edit / get / delete, the Resumable Upload for sample
 * media, `debug_token`, and the readiness and library reads.
 *
 * - The Graph version is read from `whatsappGraphBase()` on every call, never
 *   at construction.
 * - A non-2xx answer becomes a `MetaGraphError` (map it with
 *   `mapMetaWriteError`); an abort, timeout or dropped connection becomes a
 *   `MetaNoAnswerError`.
 */

export const META_WRITE_TIMEOUT_MS = 30_000;
export const META_UPLOAD_TIMEOUT_MS = 120_000;

export interface CreatedTemplate {
  id: string;
  status: string;
  category: string;
}

export interface LibraryQuery {
  search?: string;
  topic?: string;
  language?: string;
  after?: string;
  limit: number;
}

type Json = Record<string, any>;

function query(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

@Injectable()
export class TemplateGraphClient {
  /** One Graph round trip. Resolves with the parsed body of a 2xx answer. */
  private async call(
    operation: string,
    url: string,
    init: RequestInit & { timeoutMs?: number } = {},
  ): Promise<Json> {
    const { timeoutMs = META_WRITE_TIMEOUT_MS, ...rest } = init;
    const signal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await fetch(url, { ...rest, signal });
    } catch (err) {
      throw new MetaNoAnswerError(
        `${operation}: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
    if (!res.ok) {
      // A refusal whose body cannot be read is still a refusal.
      const errorBody: Json = await res.json().catch(() => ({}));
      throw metaGraphErrorFrom(
        res.status,
        errorBody,
        `${operation} failed (${res.status})`,
      );
    }
    // The timeout also covers the body read. A 2xx whose body never arrived
    // is no answer, not a refusal: Meta may already have done the write.
    let body: Json;
    try {
      body = (await res.json()) as Json;
    } catch (err) {
      throw new MetaNoAnswerError(
        `${operation}: the answer could not be read (${
          err instanceof Error ? err.message : String(err)
        })`,
        err,
      );
    }
    if (signal.aborted) {
      throw new MetaNoAnswerError(
        `${operation}: the answer was cut off`,
        signal.reason,
      );
    }
    return body;
  }

  private bearer(token: string, json = false): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    };
  }

  /**
   * Edit and delete answer `{ success: true }`. A 2xx carrying
   * `success: false` did not happen: it is a refusal (META_REJECTED_REQUEST
   * through `mapMetaWriteError`), never a success.
   */
  private confirmed(data: Json): void {
    if (data.success === false) {
      throw metaGraphErrorFrom(
        200,
        data,
        'Meta answered without confirming the change.',
      );
    }
  }

  private created(operation: string, data: Json): CreatedTemplate {
    if (data.id === undefined || data.id === null) {
      throw metaGraphErrorFrom(200, data, `${operation} returned no id`);
    }
    return {
      id: String(data.id),
      status: String(data.status ?? ''),
      category: String(data.category ?? ''),
    };
  }

  async createTemplate(
    token: string,
    wabaId: string,
    body: MetaCreateBody & { name: string; language: string },
  ): Promise<CreatedTemplate> {
    const data = await this.call(
      'Template create',
      `${whatsappGraphBase()}/${wabaId}/message_templates`,
      {
        method: 'POST',
        headers: this.bearer(token, true),
        body: JSON.stringify(body),
        timeoutMs: META_WRITE_TIMEOUT_MS,
      },
    );
    return this.created('Template create', data);
  }

  async createFromLibrary(
    token: string,
    wabaId: string,
    body: {
      name: string;
      language: string;
      category: string;
      library_template_name: string;
      library_template_button_inputs?: object[];
    },
  ): Promise<CreatedTemplate> {
    const data = await this.call(
      'Library template create',
      `${whatsappGraphBase()}/${wabaId}/message_templates`,
      {
        method: 'POST',
        headers: this.bearer(token, true),
        body: JSON.stringify(body),
      },
    );
    return this.created('Library template create', data);
  }

  async editTemplate(
    token: string,
    metaTemplateId: string,
    body: {
      components: object[];
      parameter_format?: string;
      message_send_ttl_seconds?: number;
    },
  ): Promise<void> {
    const data = await this.call(
      'Template edit',
      `${whatsappGraphBase()}/${metaTemplateId}`,
      {
        method: 'POST',
        headers: this.bearer(token, true),
        body: JSON.stringify(body),
      },
    );
    this.confirmed(data);
  }

  async getTemplate(
    token: string,
    metaTemplateId: string,
  ): Promise<{
    id: string;
    name: string;
    language: string;
    status: string;
    category: string;
    parameter_format?: string;
    message_send_ttl_seconds?: number;
    components: unknown[];
  }> {
    const data = await this.call(
      'Template read',
      `${whatsappGraphBase()}/${metaTemplateId}${query({
        fields:
          'id,name,language,status,category,parameter_format,message_send_ttl_seconds,components',
      })}`,
      { headers: this.bearer(token) },
    );
    return {
      id: String(data.id),
      name: String(data.name),
      language: String(data.language),
      status: String(data.status),
      category: String(data.category),
      ...(typeof data.parameter_format === 'string'
        ? { parameter_format: data.parameter_format }
        : {}),
      ...(typeof data.message_send_ttl_seconds === 'number'
        ? { message_send_ttl_seconds: data.message_send_ttl_seconds }
        : {}),
      components: Array.isArray(data.components) ? data.components : [],
    };
  }

  /**
   * One language, by `?name=&hsm_id=`. `hsmId` is required: a name-only
   * delete removes every language of the name at Meta, including languages
   * another workspace on the same WABA mirrors, so it is never sent.
   */
  async deleteTemplate(
    token: string,
    wabaId: string,
    name: string,
    hsmId: string,
  ): Promise<void> {
    // `query()` drops an empty value, which would send the delete by name only.
    if (!hsmId) {
      throw new Error(
        'Template delete needs an hsm_id: refusing a name-only delete',
      );
    }
    const data = await this.call(
      'Template delete',
      `${whatsappGraphBase()}/${wabaId}/message_templates${query({
        name,
        hsm_id: hsmId,
      })}`,
      { method: 'DELETE', headers: this.bearer(token) },
    );
    this.confirmed(data);
  }

  /** The app a token belongs to; Resumable Upload sessions hang off that app. */
  async getTokenAppId(token: string): Promise<string> {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      throw new Error('META_APP_ID / META_APP_SECRET are not configured');
    }
    const data = await this.call(
      'Token inspection',
      `${whatsappGraphBase()}/debug_token${query({
        input_token: token,
        access_token: `${appId}|${appSecret}`,
      })}`,
    );
    const id = data.data?.app_id;
    if (id === undefined || id === null) {
      throw metaGraphErrorFrom(
        200,
        data,
        'Token inspection returned no app_id',
      );
    }
    return String(id);
  }

  async createUploadSession(
    token: string,
    appId: string,
    file: { name: string; length: number; type: string },
  ): Promise<string> {
    const data = await this.call(
      'Upload session',
      `${whatsappGraphBase()}/${appId}/uploads${query({
        file_name: file.name,
        file_length: file.length,
        file_type: file.type,
        access_token: token,
      })}`,
      { method: 'POST' },
    );
    if (typeof data.id !== 'string') {
      throw metaGraphErrorFrom(200, data, 'Upload session returned no id');
    }
    return data.id;
  }

  async uploadBytes(
    token: string,
    sessionId: string,
    bytes: Buffer,
  ): Promise<string> {
    const data = await this.call(
      'Upload',
      `${whatsappGraphBase()}/${sessionId}`,
      {
        method: 'POST',
        headers: { Authorization: `OAuth ${token}`, file_offset: '0' },
        // Buffer is an ArrayBuffer-backed Uint8Array here; TS types it wider.
        body: bytes as Uint8Array<ArrayBuffer>,
        timeoutMs: META_UPLOAD_TIMEOUT_MS,
      },
    );
    if (typeof data.h !== 'string') {
      throw metaGraphErrorFrom(200, data, 'Upload returned no handle');
    }
    return data.h;
  }

  async listProductCatalogs(
    token: string,
    wabaId: string,
  ): Promise<{ id: string; name: string }[]> {
    const data = await this.call(
      'Catalog list',
      `${whatsappGraphBase()}/${wabaId}/product_catalogs${query({
        fields: 'id,name',
        limit: 100,
      })}`,
      { headers: this.bearer(token) },
    );
    return this.rows(data).map((c) => ({
      id: String(c.id),
      name: String(c.name ?? ''),
    }));
  }

  async listFlows(
    token: string,
    wabaId: string,
  ): Promise<
    { id: string; name: string; status: string; categories: string[] }[]
  > {
    const data = await this.call(
      'Flow list',
      `${whatsappGraphBase()}/${wabaId}/flows${query({
        fields: 'id,name,status,categories',
        limit: 100,
      })}`,
      { headers: this.bearer(token) },
    );
    return this.rows(data).map((f) => ({
      id: String(f.id),
      name: String(f.name ?? ''),
      status: String(f.status ?? ''),
      categories: Array.isArray(f.categories) ? f.categories.map(String) : [],
    }));
  }

  async getPhoneCallingStatus(
    token: string,
    phoneNumberId: string,
  ): Promise<'ENABLED' | 'DISABLED' | null> {
    const data = await this.call(
      'Calling status',
      `${whatsappGraphBase()}/${phoneNumberId}/settings`,
      { headers: this.bearer(token) },
    );
    const status: unknown = data.calling?.status;
    return status === 'ENABLED' || status === 'DISABLED' ? status : null;
  }

  async listLibrary(
    token: string,
    q: LibraryQuery,
  ): Promise<{ data: unknown[]; after: string | null; total: number | null }> {
    const data = await this.call(
      'Library list',
      `${whatsappGraphBase()}/message_template_library${query({
        search: q.search,
        topic: q.topic,
        language: q.language,
        after: q.after,
        limit: q.limit,
      })}`,
      { headers: this.bearer(token) },
    );
    const after: unknown = data.paging?.cursors?.after;
    const total: unknown = data.summary?.total_count;
    return {
      data: this.rows(data),
      after: typeof after === 'string' && after.length > 0 ? after : null,
      total: typeof total === 'number' ? total : null,
    };
  }

  private rows(data: Json): Json[] {
    return Array.isArray(data.data) ? (data.data as Json[]) : [];
  }
}
