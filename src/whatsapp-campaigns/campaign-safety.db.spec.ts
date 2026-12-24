// What must hold when something else happens at the same moment: another
// campaign, a "Stop", an edit, a person who left.

import type { ListConversationsQueryDto } from '../inbox/conversations/dto/list-conversations.query';
import { ConversationListService } from '../inbox/conversations/services/conversation-list.service';
import { ConversationPresenter } from '../inbox/conversations/services/conversation-presenter.service';
import { describeInboxDb, seedMember } from '../inbox/testing/inbox-db';
import type { NotificationEmitterService } from '../notifications/notification-emitter.service';
import { RecipientsService } from '../notifications/recipients.service';
import { loadCampaignBriefs } from './campaign-brief';
import { CampaignNotifyService } from './campaign-notify.service';
import { noteTemplateSent } from './send-ledger';
import { codeOf, seedPerson, seedTemplate, WABA } from './testing/campaign-db';
import {
  metaError,
  phoneOf,
  RULES,
  seconds,
  seedReady,
  webhook,
  withRunWorld,
  type RunWorld,
} from './testing/run-world';

const HOUR = 3_600_000;

const launch = async (w: RunWorld, people: number, from = 0) => {
  const id = await seedReady(w, people, { from });
  await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people });
  return id;
};

const states = async (w: RunWorld, id: string) =>
  (await w.people(id)).map((p) =>
    p.reason ? `${p.state}:${p.reason}` : p.state,
  );

const setTemplate = (w: RunWorld, id: string, status: string) =>
  w.client.query(
    `UPDATE whatsapp_message_templates SET status = $2 WHERE id IN
       (SELECT template_id FROM whatsapp_campaign_messages WHERE campaign_id = $1)`,
    [id, status],
  );

const waOf = async (w: RunWorld, id: string) =>
  (
    await w.client.query<{
      pause_reason: string | null;
      allowed_again_at: Date | null;
      start_at: Date | null;
    }>(`SELECT * FROM whatsapp_campaigns WHERE campaign_id = $1`, [id])
  ).rows[0];

describeInboxDb('Campaigns when things happen at once (real Postgres)', () => {
  it('a campaign that can’t send never holds the others up', () =>
    withRunWorld(async (w) => {
      w.meta = { perDay: 3, isUnlimited: false };
      const first = await launch(w, 4);
      const second = await launch(w, 4, 100);
      await setTemplate(w, first, 'PENDING');
      await w.drain();
      expect(await states(w, first)).toEqual(Array(4).fill('waiting'));
      expect(
        (await states(w, second)).filter((s) => s === 'sent'),
      ).toHaveLength(3);

      await setTemplate(w, first, 'APPROVED');
      await w.client.query(
        `UPDATE whatsapp_campaigns SET channel_id = NULL WHERE campaign_id = $1`,
        [first],
      );
      await w.client.query(`DELETE FROM whatsapp_send_ledger`);
      await w.drain();
      expect(await states(w, second)).toEqual(Array(4).fill('sent'));
      await w.tick.sweep(new Date());
      expect(await w.statusOf(first)).toBe('paused');
      expect((await waOf(w, first)).pause_reason).toBe('number');
    }));

  it('"Stop" during a batch puts nobody back in line', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 3);
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET state = 'failed', reason = 'temporary', failed_at = now()
          WHERE campaign_id = $1 AND send_order = 1`,
        [id],
      );
      let stop: Promise<void> | null = null;
      w.send.mockImplementation(async () => {
        stop ??= w.lifecycle.stop(w.workspaceId, w.ownerId, id);
        await stop;
        throw metaError(131000);
      });
      await w.drain();
      const stopped = Array<string>(2).fill('skipped:campaign_stopped');
      expect(await states(w, id)).toEqual(['failed:temporary', ...stopped]);

      await w.lifecycle.retry(w.workspaceId, w.ownerId, id);
      expect(await states(w, id)).toEqual(['waiting', ...stopped]);
      expect((await loadCampaignBriefs(w.db, [id])).get(id)).toMatchObject({
        isStopped: false,
      });
    }));

  it('two campaigns at once reach a person once', () =>
    withRunWorld(async (w) => {
      const a = await seedReady(w, 3);
      const b = (await w.campaigns.duplicate(w.workspaceId, w.ownerId, a)).id;
      await w.campaigns.update(w.workspaceId, b, {
        sendMode: 'now',
        quietHours: { enabled: false, from: '21:00', to: '09:00' },
        skipRecentDays: 2,
      });
      for (const id of [a, b]) {
        await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people: 3 });
      }
      await w.client.query(
        `UPDATE contacts SET phone_e164 = '+923007654321' WHERE phone_e164 = $1`,
        [phoneOf(2)],
      );
      await w.drain();
      expect((await states(w, a)).sort()).toEqual([
        'sent',
        'sent',
        'skipped:number_changed',
      ]);
      expect((await states(w, b)).sort()).toEqual([
        'skipped:number_changed',
        'skipped:recent',
        'skipped:recent',
      ]);
      expect(w.send).toHaveBeenCalledTimes(2);
    }));

  it('templates from the Inbox use the same daily limit', () =>
    withRunWorld(async (w) => {
      w.meta = { perDay: 3, isUnlimited: false };
      await noteTemplateSent(w.db, WABA, '923009999991');
      await noteTemplateSent(w.db, WABA, 'US.abc');
      await noteTemplateSent(w.db, null, '923009999992');
      const id = await launch(w, 4);
      await w.drain();
      expect((await states(w, id)).filter((s) => s === 'sent')).toHaveLength(2);
    }));

  it('"Continue" keeps to a new start time, and asks for the number', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 2);
      const at = (hours: number) => new Date(Date.now() + hours * HOUR);
      const set = (startAt: Date) =>
        w.campaigns.update(
          w.workspaceId,
          id,
          { sendMode: 'later', startAt: startAt.toISOString() },
          { canBroadcast: true },
        );
      await set(at(1));
      await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people: 2 });
      await setTemplate(w, id, 'REJECTED');
      await w.tick.sweep(at(2));
      expect(await w.statusOf(id)).toBe('paused');
      expect((await waOf(w, id)).pause_reason).toBe('not_ready');

      await setTemplate(w, id, 'APPROVED');
      const tomorrow = at(30);
      await set(tomorrow);
      const resume = (people?: number) =>
        w.lifecycle.resume(w.workspaceId, w.ownerId, id, { people });
      expect(await codeOf(resume())).toBe('PEOPLE_CHANGED');
      await resume(2);
      expect(await w.statusOf(id)).toBe('scheduled');
      expect((await waOf(w, id)).start_at).toEqual(tomorrow);
      await w.drain();
      expect(w.send).not.toHaveBeenCalled();
    }));

  it('asks again when the lists grew far beyond what was confirmed', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 2);
      const startAt = new Date(Date.now() + HOUR);
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'later',
        startAt: startAt.toISOString(),
      });
      await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people: 2 });
      const { rows } = await w.client.query<{ tag: string }>(
        `SELECT tag FROM whatsapp_campaign_sources WHERE campaign_id = $1`,
        [id],
      );
      for (let n = 0; n < 60; n += 1) {
        await seedPerson(w, { phone: phoneOf(500 + n), tags: [rows[0].tag] });
      }
      await w.tick.sweep(new Date(startAt.getTime() + 1000));
      expect(await w.statusOf(id)).toBe('paused');
      expect((await waOf(w, id)).pause_reason).toBe('more_people');
      expect(await w.people(id)).toHaveLength(0);

      await w.lifecycle.resume(
        w.workspaceId,
        w.ownerId,
        id,
        { people: 62 },
        new Date(startAt.getTime() + 2000),
      );
      expect(await w.people(id)).toHaveLength(62);
    }));

  it('a yes counts only for the campaign that was read', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      const read = await w.campaigns.get(w.workspaceId, id);
      await w.client.query(
        `UPDATE campaigns SET updated_at = updated_at - interval '1 minute' WHERE id = $1`,
        [id],
      );
      const yes = (updatedAt: string) =>
        w.lifecycle.launch(w.workspaceId, w.ownerId, id, {
          people: 1,
          updatedAt,
        });
      expect(await codeOf(yes(read.updatedAt))).toBe('CAMPAIGN_CHANGED');
      await yes((await w.campaigns.get(w.workspaceId, id)).updatedAt);
      expect(await w.statusOf(id)).toBe('active');
    }));

  it('a message Meta paused is announced only when Meta allows it', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 2);
      w.send.mockRejectedValue(metaError(132015));
      await w.drain();
      expect((await waOf(w, id)).pause_reason).toBe('template_paused');
      await w.tick.sweep(new Date());
      expect((await waOf(w, id)).allowed_again_at).toBeNull();

      await w.lifecycle.changeRest(w.workspaceId, w.ownerId, id, {
        templateId: await seedTemplate(w),
        rules: RULES,
      });
      expect((await waOf(w, id)).allowed_again_at).not.toBeNull();
      await w.tick.sweep(new Date());
      expect(w.news.map((n) => n.news.kind)).toEqual(['paused']);
    }));

  it('changing to marketing leaves out United States numbers', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      const { rows } = await w.client.query<{ tag: string }>(
        `SELECT tag FROM whatsapp_campaign_sources WHERE campaign_id = $1`,
        [id],
      );
      await seedPerson(w, { phone: '+12133734253', tags: [rows[0].tag] });
      await w.campaigns.setMessage(w.workspaceId, id, {
        templateId: await seedTemplate(w, { category: 'UTILITY' }),
        rules: RULES,
      });
      await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people: 2 });
      await w.lifecycle.changeRest(w.workspaceId, w.ownerId, id, {
        templateId: await seedTemplate(w),
        rules: RULES,
      });
      expect((await states(w, id)).sort()).toEqual([
        'skipped:us_number',
        'waiting',
      ]);
    }));

  it('an unknown time zone doesn’t stop the planning', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 1);
      await w.client.query(`UPDATE workspace SET timezone = 'Mars/Base'`);
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET planned_on = NULL`,
      );
      await w.tick.sweep(new Date());
      const { rows } = await w.client.query<{ n: number }>(
        `SELECT count(planned_on)::int AS n FROM whatsapp_campaign_recipients WHERE campaign_id = $1`,
        [id],
      );
      expect(rows[0].n).toBe(1);
    }));

  it('an old receipt is no reason to send to someone again', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 2);
      w.send.mockResolvedValueOnce({
        messageId: 'wamid.ok',
        waId: null,
        isHeld: false,
      });
      w.send.mockRejectedValueOnce(
        metaError(null, { httpStatus: 0, type: 'NETWORK' }),
      );
      await w.drain();
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET claimed_at = now() - interval '20 minutes'`,
      );
      const heard = async (minutesAgo: number) => {
        await w.signals.apply(
          await webhook(w, {
            statuses: [
              {
                id: 'wamid.ok',
                status: 'delivered',
                recipient_id: phoneOf(0).slice(1),
                timestamp: seconds(new Date(Date.now() - minutesAgo * 60_000)),
              },
            ],
          }),
        );
        await w.tick.sweep(new Date());
        return (await states(w, id)).filter((s) => s !== 'delivered');
      };
      expect(await heard(30)).toEqual(['checking']);
      expect(await heard(1)).toEqual(['waiting']);
    }));

  it('a chat written late shows the words the person got', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 2);
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET next_try_at = now() + interval '1 hour'
          WHERE campaign_id = $1 AND send_order = 2`,
        [id],
      );
      await w.drain();
      await w.client.query(`DELETE FROM inbox_items`);
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients
            SET thread_key = NULL, sent_at = sent_at - interval '5 minutes',
                claimed_at = claimed_at - interval '5 minutes'
          WHERE state = 'sent'`,
      );
      const { rows: t } = await w.client.query<{ template_id: string }>(
        `SELECT template_id FROM whatsapp_campaign_messages WHERE campaign_id = $1`,
        [id],
      );
      await w.lifecycle.changeRest(w.workspaceId, w.ownerId, id, {
        templateId: t[0].template_id,
        rules: {
          blanks: [
            {
              component: 'BODY',
              key: '1',
              rule: { from: 'same', text: 'friend' },
            },
          ],
        },
      });
      await w.tick.sweep(new Date());
      const { rows } = await w.client.query<{ text: string }>(
        `SELECT text FROM inbox_items`,
      );
      expect(rows.map((r) => r.text)).toEqual(['Hi P0, hello.']);
    }));

  it('"Hide campaigns" keeps a question that came before the campaign', () =>
    withRunWorld(async (w) => {
      await launch(w, 1);
      await w.drain();
      const list = new ConversationListService(
        w.db,
        new ConversationPresenter(w.db),
      );
      const shown = async () =>
        (
          await list.list(w.workspaceId, w.ownerId, {
            hideCampaigns: true,
          } as ListConversationsQueryDto)
        ).rows.length;
      expect(await shown()).toBe(0);
      await w.client.query(`UPDATE inbox_conversations SET unread_count = 1`);
      expect(await shown()).toBe(1);
    }));

  it('news goes to people who are still here', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      const member = await seedMember(w.client, w.workspaceId, 'MEMBER');
      const admin = await seedMember(w.client, w.workspaceId, 'ADMIN');
      const told: string[] = [];
      const notify = new CampaignNotifyService(
        w.db,
        {
          whatsappCampaignUpdate: (userId: string) => {
            told.push(userId);
            return Promise.resolve();
          },
        } as unknown as NotificationEmitterService,
        new RecipientsService(w.db),
      );
      const tell = async (...news: Parameters<typeof notify.tell>[1][]) => {
        told.length = 0;
        for (const n of news) await notify.tell(id, n);
        return [...told];
      };
      await w.approval.ask(w.workspaceId, member, id, { approverId: admin });
      expect(await tell({ kind: 'reminded', note: null })).toEqual([admin]);
      expect(await tell({ kind: 'finished', people: 1 })).toEqual([
        w.ownerId,
        member,
      ]);
      await w.client.query(
        `DELETE FROM workspace_invitations WHERE workspace_id = $1`,
        [w.workspaceId],
      );
      expect(await tell({ kind: 'reminded', note: null })).toEqual([w.ownerId]);
      expect(await tell({ kind: 'approved' })).toEqual([]);
      expect(await tell({ kind: 'finished', people: 1 })).toEqual([w.ownerId]);
    }));
});
