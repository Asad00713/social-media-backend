// A workspace with a WhatsApp number, contacts and templates in a real, local
// Postgres, for the campaign DB specs. Everything is rolled back.

import type { PoolClient } from 'pg';
import type { ChannelService } from '../../channels/services/channel.service';
import {
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from '../../inbox/testing/inbox-db';
import type { DbType } from '../../planner/testing/rollback-db';
import type { WhatsAppNewMessageService } from '../../inbox/whatsapp-new-message/whatsapp-new-message.service';
import { TemplateReadService } from '../../whatsapp-templates/template-read.service';
import type { TemplateSyncService } from '../../whatsapp-templates/template-sync.service';
import { WabaResolver } from '../../whatsapp-templates/waba-resolver.service';
import { CampaignAudienceService } from '../campaign-audience.service';
import { WhatsAppCampaignsService } from '../whatsapp-campaigns.service';

const MIGRATIONS = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
  '0119_campaign_sync.sql',
  '0120_whatsapp_campaigns.sql',
];

export const WABA = 'waba-1';

const asType = <T>(impl: object): T => impl as unknown as T;

export interface World {
  db: DbType;
  client: PoolClient;
  workspaceId: string;
  ownerId: string;
  channelId: number;
  campaigns: WhatsAppCampaignsService;
  audience: CampaignAudienceService;
  /** What Meta says about the number; null = Meta does not answer. */
  meta: { perDay: number | null; isUnlimited: boolean } | null;
}

export function withCampaignDb(fn: (w: World) => Promise<void>): Promise<void> {
  return withInboxDb(async (db, client) => {
    const { workspaceId, ownerId } = await seedWorkspace(client);
    const channelId = await seedNumber(client, workspaceId);
    const channels = channelsOf(client);
    const w: World = {
      db,
      client,
      workspaceId,
      ownerId,
      channelId,
      meta: { perDay: 250, isUnlimited: false },
      campaigns: new WhatsAppCampaignsService(
        db,
        channels,
        new WabaResolver(channels),
        new TemplateReadService(
          db,
          new WabaResolver(channels),
          asType<TemplateSyncService>({}),
        ),
      ),
      audience: null as unknown as CampaignAudienceService,
    };
    w.audience = new CampaignAudienceService(db, healthOf(w));
    await fn(w);
  }, MIGRATIONS);
}

function healthOf(w: World): WhatsAppNewMessageService {
  return asType<WhatsAppNewMessageService>({
    health: () =>
      w.meta
        ? Promise.resolve({
            quality: { rating: 'GREEN', level: 'high' },
            limit: { tier: 'T', isSet: true, ...w.meta },
          })
        : Promise.reject(new Error('Meta is down')),
  });
}

/** The live channels of a workspace, read from the real table. */
function channelsOf(client: PoolClient): ChannelService {
  return asType<ChannelService>({
    getWorkspaceChannels: async (
      workspaceId: string,
      q: { platform: string },
    ) => {
      const r = await client.query<{
        id: string;
        account_name: string;
        metadata: Record<string, unknown>;
      }>(
        `SELECT id, account_name, metadata FROM social_media_channels
          WHERE workspace_id = $1 AND platform = $2 AND is_active ORDER BY id`,
        [workspaceId, q.platform],
      );
      return r.rows.map((c) => ({
        id: Number(c.id),
        accountName: c.account_name,
        nickname: null,
        metadata: c.metadata,
      }));
    },
  });
}

export async function seedNumber(
  client: PoolClient,
  workspaceId: string,
  wabaId = WABA,
): Promise<number> {
  const id = await seedChannel(client, workspaceId, 'whatsapp', {
    accountName: 'Asad',
  });
  await client.query(
    `UPDATE social_media_channels SET metadata = $2::jsonb WHERE id = $1`,
    [id, JSON.stringify({ wabaId, displayPhoneNumber: '+92 300 0001100' })],
  );
  return id;
}

export async function seedTemplate(
  w: Pick<World, 'client' | 'workspaceId' | 'channelId'>,
  over: {
    wabaId?: string;
    status?: string;
    category?: string;
    body?: string;
  } = {},
): Promise<string> {
  const r = await w.client.query<{ id: string }>(
    `INSERT INTO whatsapp_message_templates
       (workspace_id, channel_id, waba_id, meta_template_id, name, language,
        category, status, parameter_format, components)
     VALUES ($1, $2, $3, $4, $4, 'en', $5, $6, 'POSITIONAL', $7::jsonb)
     RETURNING id`,
    [
      w.workspaceId,
      w.channelId,
      over.wabaId ?? WABA,
      `t${Math.random().toString(36).slice(2, 12)}`,
      over.category ?? 'MARKETING',
      over.status ?? 'APPROVED',
      JSON.stringify([{ type: 'BODY', text: over.body ?? 'Hi {{1}}, hello.' }]),
    ],
  );
  return r.rows[0].id;
}

export async function seedPerson(
  w: Pick<World, 'client' | 'workspaceId'> & { channelId?: number },
  p: {
    name?: string | null;
    phone?: string | null;
    email?: string | null;
    tags?: string[];
    hasOptIn?: boolean;
  },
): Promise<string> {
  const r = await w.client.query<{ id: string }>(
    `INSERT INTO contacts (workspace_id, name, phone_e164, email, tags, source)
     VALUES ($1, $2, $3, $4, $5, 'manual') RETURNING id`,
    [
      w.workspaceId,
      p.name ?? null,
      p.phone ?? null,
      p.email ?? null,
      p.tags ?? [],
    ],
  );
  if (p.phone && w.channelId && p.hasOptIn !== false) {
    await w.client.query(
      `INSERT INTO whatsapp_contact_consents (channel_id, contact_key)
       VALUES ($1, $2)`,
      [w.channelId, p.phone.slice(1)],
    );
  }
  return r.rows[0].id;
}

export async function seedFile(
  w: Pick<World, 'client' | 'workspaceId' | 'ownerId'>,
  fileName: string,
  contactIds: string[],
): Promise<string> {
  const r = await w.client.query<{ id: string }>(
    `INSERT INTO contact_imports (workspace_id, user_id, file_name, format, status)
     VALUES ($1, $2, $3, 'csv', 'finished') RETURNING id`,
    [w.workspaceId, w.ownerId, fileName],
  );
  for (const id of contactIds) {
    await w.client.query(
      `INSERT INTO contact_import_members (import_id, contact_id) VALUES ($1, $2)`,
      [r.rows[0].id, id],
    );
  }
  return r.rows[0].id;
}

/** Records that campaign `id` reached these phones. */
export async function seedSent(
  w: Pick<World, 'client' | 'workspaceId'>,
  id: string,
  people: {
    phone: string;
    state?: string;
    isRead?: boolean;
    isReplied?: boolean;
    daysAgo?: number;
    plannedOn?: string;
  }[],
): Promise<void> {
  const run = await w.client.query<{ id: string }>(
    `INSERT INTO whatsapp_campaign_runs (campaign_id, number, planned_at)
     SELECT $1, count(*) + 1, now() FROM whatsapp_campaign_runs WHERE campaign_id = $1
     RETURNING id`,
    [id],
  );
  for (const p of people) {
    const state = p.state ?? 'delivered';
    const sentAt =
      state === 'waiting'
        ? null
        : new Date(Date.now() - (p.daysAgo ?? 0) * 86_400_000);
    await w.client.query(
      `INSERT INTO whatsapp_campaign_recipients
         (workspace_id, campaign_id, run_id, message_id, phone_e164, state,
          sent_at, delivered_at, read_at, replied_at, planned_on)
       SELECT $1, $2, $3, m.id, $4, $5, $6, $6, $7, $8, $9
         FROM whatsapp_campaign_messages m WHERE m.campaign_id = $2`,
      [
        w.workspaceId,
        id,
        run.rows[0].id,
        p.phone,
        state,
        sentAt,
        p.isRead ? sentAt : null,
        p.isReplied ? sentAt : null,
        p.plannedOn ?? null,
      ],
    );
  }
}

/** The code of our error envelope, or the error itself when it isn't ours. */
export async function codeOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    const body = (err as { getResponse?: () => unknown }).getResponse?.();
    return (body as { code?: string } | undefined)?.code ?? err;
  }
  return 'no error';
}
