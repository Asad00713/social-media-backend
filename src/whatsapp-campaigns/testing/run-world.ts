// A campaign world that sends: the real services on a real Postgres, with
// Meta, the queue and the bell replaced.

import type { Queue } from 'bullmq';
import {
  MetaGraphError,
  type MetaGraphErrorInit,
} from '../../channels/services/meta-graph';
import type { WhatsAppService } from '../../channels/services/whatsapp.service';
import { ConversationSyncService } from '../../inbox/conversations/services/conversation-sync.service';
import type { InboxRealtimeService } from '../../inbox/conversations/services/inbox-realtime.service';
import type { InboxService } from '../../inbox/inbox.service';
import { WhatsAppCampaignMessagesService } from '../../inbox/services/whatsapp-campaign-messages.service';
import type { WhatsAppNewMessageService } from '../../inbox/whatsapp-new-message/whatsapp-new-message.service';
import type { TemplateImageService } from '../../media/template-image.service';
import { RecipientsService } from '../../notifications/recipients.service';
import type { DbType } from '../../planner/testing/rollback-db';
import { CampaignAccountService } from '../campaign-account.service';
import { CampaignApprovalService } from '../campaign-approval.service';
import { CampaignAudienceService } from '../campaign-audience.service';
import { CampaignChatsService } from '../campaign-chats.service';
import { CampaignLifecycleService } from '../campaign-lifecycle.service';
import type {
  CampaignNews,
  CampaignNotifyService,
} from '../campaign-notify.service';
import { CampaignOffersService } from '../campaign-offers.service';
import { CampaignReadyService } from '../campaign-ready.service';
import { CampaignReportService } from '../campaign-report.service';
import { CampaignRunService } from '../campaign-run.service';
import { CampaignSenderService } from '../campaign-sender.service';
import { CampaignSignalsService } from '../campaign-signals.service';
import { CampaignTickService } from '../campaign-tick.service';
import { CampaignTimesService } from '../campaign-times.service';
import type { MessageRules } from '../types/message-rules';
import {
  channelsOf,
  seedPerson,
  seedTemplate,
  withCampaignDb,
  type World,
} from './campaign-db';

const asType = <T>(impl: object): T => impl as unknown as T;

/** Any method of it does nothing. */
const silent = <T>(): T =>
  new Proxy({}, { get: () => () => undefined }) as unknown as T;

export const RULES: MessageRules = {
  blanks: [
    {
      component: 'BODY',
      key: '1',
      rule: { from: 'contact', field: 'first_name', fallback: 'there' },
    },
  ],
};

type Send = WhatsAppService['sendCampaignTemplate'];

export interface RunWorld extends World {
  runs: CampaignRunService;
  sender: CampaignSenderService;
  signals: CampaignSignalsService;
  tick: CampaignTickService;
  lifecycle: CampaignLifecycleService;
  approval: CampaignApprovalService;
  report: CampaignReportService;
  offers: CampaignOffersService;
  times: CampaignTimesService;
  ready: CampaignReadyService;
  accounts: CampaignAccountService;
  send: jest.Mock<ReturnType<Send>, Parameters<Send>>;
  news: { id: string; news: CampaignNews }[];
  /** Sends until nobody is due. */
  drain: () => Promise<void>;
  people: (id: string) => Promise<PersonRow[]>;
  statusOf: (id: string) => Promise<string>;
}

export interface PersonRow {
  id: string;
  phone: string;
  state: string;
  reason: string | null;
  attempts: number;
  meta: string | null;
  wa_id: string | null;
  thread_key: string | null;
  replied_at: Date | null;
  stopped_at: Date | null;
  next_try_at: Date | null;
}

/** Everything a sender needs, on any connection. */
export function sendingServices(
  db: DbType,
  audience: CampaignAudienceService,
  channels: ReturnType<typeof channelsOf>,
  numbers: WhatsAppNewMessageService,
  send: RunWorld['send'],
  news: RunWorld['news'],
) {
  const whatsapp = asType<WhatsAppService>({
    sendCampaignTemplate: send,
    getWabaOwner: () => Promise.resolve({ businessId: null, hasFunding: null }),
    getTemplateClicks: () => Promise.resolve(3),
  });
  const notify = asType<CampaignNotifyService>({
    tell: (id: string, n: CampaignNews) => {
      news.push({ id, news: n });
      return Promise.resolve([]);
    },
  });
  const realtime = silent<InboxRealtimeService>();
  const sync = new ConversationSyncService(db, realtime);
  const chats = new CampaignChatsService(
    db,
    new WhatsAppCampaignMessagesService(db, sync, realtime),
    channels,
  );
  const accounts = new CampaignAccountService(db, channels, whatsapp, numbers);
  const runs = new CampaignRunService(
    db,
    audience,
    notify,
    asType<Queue>({ add: () => Promise.resolve() }),
  );
  const sender = new CampaignSenderService(
    db,
    channels,
    whatsapp,
    accounts,
    runs,
    chats,
    asType<TemplateImageService>({
      forTemplate: (l: string) => Promise.resolve(l),
    }),
  );
  sender.sleep = () => Promise.resolve();
  return { whatsapp, notify, chats, accounts, runs, sender };
}

export function withRunWorld(
  fn: (w: RunWorld) => Promise<void>,
): Promise<void> {
  return withCampaignDb(async (base) => {
    const { db, client, audience } = base;
    const channels = channelsOf(client);
    const news: RunWorld['news'] = [];
    let n = 0;
    const send: RunWorld['send'] = jest.fn((_token, _pnid, i) =>
      Promise.resolve({
        messageId: `wamid.${(n += 1)}`,
        waId: i.to,
        isHeld: false,
      }),
    );
    const numbers = asType<WhatsAppNewMessageService>({
      health: () =>
        Promise.resolve({
          quality: { rating: 'GREEN', level: 'high' },
          limit: { tier: 'T', isSet: true, ...base.meta },
        }),
    });
    const s = sendingServices(db, audience, channels, numbers, send, news);
    const inbox = asType<InboxService>({
      findChannelByPlatformAccount: async (_p: string, pnid: string) => {
        const r = await client.query<{
          id: number;
          workspace_id: string;
          metadata: object;
        }>(
          `SELECT id, workspace_id, metadata FROM social_media_channels
            WHERE platform_account_id = $1`,
          [pnid],
        );
        const c = r.rows[0];
        return (
          c && {
            id: Number(c.id),
            workspaceId: c.workspace_id,
            metadata: c.metadata,
          }
        );
      },
    });
    const signals = new CampaignSignalsService(db, inbox, s.accounts, s.runs);
    const w: RunWorld = Object.assign(base, {
      ...s,
      send,
      news,
      signals,
      tick: new CampaignTickService(db, s.runs, s.chats, s.notify),
      lifecycle: new CampaignLifecycleService(
        db,
        audience,
        s.accounts,
        s.runs,
        s.notify,
      ),
      approval: new CampaignApprovalService(
        db,
        audience,
        new RecipientsService(db),
        s.notify,
      ),
      report: new CampaignReportService(db, channels, s.whatsapp, silent()),
      offers: new CampaignOffersService(db, signals),
      times: new CampaignTimesService(db),
      ready: new CampaignReadyService(
        db,
        audience,
        s.accounts,
        new RecipientsService(db),
        silent(),
      ),
      drain: () => s.sender.run(base.channelId, () => false),
      people: async (id: string) =>
        (
          await client.query<PersonRow>(
            `SELECT id, phone_e164 AS phone, state, reason, attempts,
                    meta_message_id AS meta, wa_id, thread_key, replied_at,
                    stopped_at, next_try_at
               FROM whatsapp_campaign_recipients
              WHERE campaign_id = $1 ORDER BY send_order`,
            [id],
          )
        ).rows,
      statusOf: async (id: string) =>
        (
          await client.query<{ status: string }>(
            `SELECT status FROM campaigns WHERE id = $1`,
            [id],
          )
        ).rows[0].status,
    });
    await fn(w);
  });
}

export const phoneOf = (n: number) => `+92300${String(1_000_000 + n)}`;

/** A draft to `people` contacts, ready to launch, with no quiet hours. */
export async function seedReady(
  w: RunWorld,
  people: number,
  over: { from?: number; status?: string } = {},
): Promise<string> {
  const tag = `T${Math.random().toString(36).slice(2, 8)}`;
  const from = over.from ?? 0;
  for (let i = from; i < from + people; i += 1) {
    await seedPerson(w, { name: `P${i} Khan`, phone: phoneOf(i), tags: [tag] });
  }
  const { id } = await w.campaigns.create(w.workspaceId, w.ownerId, {
    name: 'Offer',
  });
  await w.campaigns.update(w.workspaceId, id, {
    sendMode: 'now',
    quietHours: { enabled: false, from: '21:00', to: '09:00' },
    skipRecentDays: null,
  });
  await w.campaigns.setMessage(w.workspaceId, id, {
    templateId: await seedTemplate(w, { status: over.status }),
    rules: RULES,
  });
  await w.audience.changeLists(w.workspaceId, id, {
    add: [{ mode: 'include', kind: 'tag', tag }],
    remove: [],
  });
  return id;
}

/** The webhook Meta posts for these receipts and messages of one number. */
export async function webhook(
  w: RunWorld,
  value: { statuses?: object[]; messages?: object[] },
): Promise<object> {
  const r = await w.client.query<{ pnid: string }>(
    `SELECT platform_account_id AS pnid FROM social_media_channels WHERE id = $1`,
    [w.channelId],
  );
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-1',
        changes: [
          {
            field: 'messages',
            value: { metadata: { phone_number_id: r.rows[0].pnid }, ...value },
          },
        ],
      },
    ],
  };
}

export const seconds = (d: Date = new Date()) =>
  String(Math.floor(d.getTime() / 1000));

export const metaError = (
  code: number | null,
  over: Partial<MetaGraphErrorInit> = {},
) =>
  new MetaGraphError({
    httpStatus: 400,
    code,
    subcode: null,
    type: null,
    message: 'refused',
    userTitle: null,
    userMessage: null,
    fbtraceId: null,
    ...over,
  });
