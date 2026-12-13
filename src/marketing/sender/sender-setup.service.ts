import { Injectable, Logger } from '@nestjs/common';
import {
  MARKETING_FIELDS,
  MARKETING_GROUP_TITLE,
  type MarketingFieldTitle,
} from '../sync/marketing-payload';
import { SenderClient } from './sender.client';

export interface SenderSetup {
  /** Field title -> the key a subscriber payload uses (`{{title}}`). */
  fieldNames: Record<MarketingFieldTitle, string>;
  groupId: string;
}

/** Re-read Sender's fields and group at most this often per process. */
export const SETUP_TTL_MS = 60 * 60 * 1000;
/** A runaway pagination guard; the account holds a handful of each. */
const MAX_PAGES = 20;

/**
 * Makes sure the 11 custom fields and the "Schedura users" group exist in
 * Sender, matched by title (case-insensitive), and caches their keys.
 *
 * Idempotent: an existing field or group is reused, only a missing one is
 * created, so it is safe on every process and every boot. A field someone
 * made by hand with another type is reused as is, with a warning.
 */
@Injectable()
export class SenderSetupService {
  private readonly logger = new Logger(SenderSetupService.name);
  private cached: { value: SenderSetup; at: number } | null = null;
  private inflight: Promise<SenderSetup> | null = null;

  constructor(private readonly client: SenderClient) {}

  ensure(now: number = Date.now()): Promise<SenderSetup> {
    if (this.cached && now - this.cached.at < SETUP_TTL_MS) {
      return Promise.resolve(this.cached.value);
    }
    if (!this.inflight) {
      this.inflight = this.bootstrap()
        .then((value) => {
          this.cached = { value, at: Date.now() };
          return value;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  private async bootstrap(): Promise<SenderSetup> {
    const existing = new Map<string, { name: string; type: string }>();
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const res = await this.client.listFields(page);
      for (const f of res.items) {
        existing.set(f.title.trim().toLowerCase(), {
          name: f.name,
          type: f.type,
        });
      }
      if (page >= res.lastPage) break;
    }

    const fieldNames = {} as Record<MarketingFieldTitle, string>;
    for (const field of MARKETING_FIELDS) {
      const found = existing.get(field.title);
      if (found) {
        if (found.type && found.type !== field.type) {
          this.logger.warn(
            `Sender field "${field.title}" is ${found.type}, expected ${field.type}; reusing it`,
          );
        }
        fieldNames[field.title] = found.name;
        continue;
      }
      const created = await this.client.createField(field.title, field.type);
      this.logger.log(`Created Sender field "${field.title}" (${field.type})`);
      fieldNames[field.title] = created.name;
    }

    let groupId: string | null = null;
    const wanted = MARKETING_GROUP_TITLE.toLowerCase();
    for (let page = 1; page <= MAX_PAGES && !groupId; page += 1) {
      const res = await this.client.listGroups(page);
      groupId =
        res.items.find((g) => g.title.trim().toLowerCase() === wanted)?.id ??
        null;
      if (page >= res.lastPage) break;
    }
    if (!groupId) {
      groupId = (await this.client.createGroup(MARKETING_GROUP_TITLE)).id;
      this.logger.log(`Created Sender group "${MARKETING_GROUP_TITLE}"`);
    }

    return { fieldNames, groupId };
  }
}
