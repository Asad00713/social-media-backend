import { ConversationListService } from '../inbox/conversations/services/conversation-list.service';
import { ConversationPresenter } from '../inbox/conversations/services/conversation-presenter.service';
import type { ListConversationsQueryDto } from '../inbox/conversations/dto/list-conversations.query';
import { describeInboxDb } from '../inbox/testing/inbox-db';
import { noteTold, recordEvent } from './campaign-events';
import {
  phoneOf,
  seedReady,
  withRunWorld,
  type RunWorld,
} from './testing/run-world';

const launch = async (w: RunWorld, people: number, from = 0) => {
  const id = await seedReady(w, people, { from });
  await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people });
  return id;
};

/** Moves everything a campaign sent `days` back. */
const age = async (w: RunWorld, id: string, days: number) => {
  await w.client.query(
    `UPDATE whatsapp_campaign_recipients SET sent_at = sent_at - $2 * interval '1 day'
      WHERE campaign_id = $1`,
    [id, days],
  );
  await w.client.query(
    `UPDATE whatsapp_campaign_runs SET started_at = started_at - $2 * interval '1 day'
      WHERE campaign_id = $1`,
    [id, days],
  );
};

describeInboxDb('What a campaign’s report tells (real Postgres)', () => {
  it('counts what Meta holds, and names who uses the same days', () =>
    withRunWorld(async (w) => {
      const other = await launch(w, 3, 50);
      const id = await launch(w, 4);
      await w.drain();
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET state = 'held'
          WHERE campaign_id = $1 AND phone_e164 = $2`,
        [id, phoneOf(1)],
      );
      const report = await w.report.report(w.workspaceId, id);
      expect(report.people).toMatchObject({ waiting: 1, held: 1, reached: 3 });
      expect(report.days).toEqual([
        { date: report.today, sent: 4, waiting: 0, followUps: 0, others: 3 },
      ]);
      expect(report.sharing).toEqual([
        { campaignId: other, name: 'Offer', people: 3 },
      ]);

      // Another day: they share nothing any more.
      await age(w, other, 3);
      const later = await w.report.report(w.workspaceId, id);
      expect(later.days[0].others).toBe(0);
      expect(later.sharing).toEqual([]);
    }));

  it('people still waiting have their day, and other campaigns theirs', () =>
    withRunWorld(async (w) => {
      const other = await launch(w, 2, 50);
      const id = await launch(w, 3);
      const report = await w.report.report(w.workspaceId, id);
      expect(report.days).toEqual([
        { date: report.today, sent: 0, waiting: 3, followUps: 0, others: 2 },
      ]);
      expect(report.sharing).toEqual([
        { campaignId: other, name: 'Offer', people: 2 },
      ]);
      const { items } = await w.report.results(w.workspaceId, id, {
        tab: 'all',
        offset: 0,
        limit: 50,
      });
      expect(items.map((p) => p.plannedOn)).toEqual(
        items.map(() => report.today),
      );
      await w.drain();
      const after = await w.report.results(w.workspaceId, id, {
        tab: 'all',
        offset: 0,
        limit: 50,
      });
      expect(after.items.every((p) => p.plannedOn === null)).toBe(true);
    }));

  it('says how many can be tried now, and tries exactly those', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 4);
      await w.drain();
      // Meta's daily cap: three failed days ago, one an hour ago.
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients
            SET state = 'failed', reason = 'meta_limit',
                failed_at = now() - CASE WHEN phone_e164 = $2
                  THEN interval '1 hour' ELSE interval '3 days' END
          WHERE campaign_id = $1`,
        [id, phoneOf(0)],
      );
      const [group] = (await w.report.report(w.workspaceId, id)).notDelivered;
      expect(group).toMatchObject({ people: 4, canRetry: true, retryLater: 1 });
      const hours = (Date.parse(group.retryFrom!) - Date.now()) / 3_600_000;
      expect(Math.round(hours)).toBe(23);

      await w.lifecycle.retry(w.workspaceId, w.ownerId, id);
      const states = (await w.people(id)).map((p) => p.state).sort();
      expect(states).toEqual(['failed', 'waiting', 'waiting', 'waiting']);
    }));

  it('pages don’t shift while replies come in; the export keeps to the search', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 5);
      await w.drain();
      const page = (offset: number, asOf?: string) =>
        w.report.results(w.workspaceId, id, {
          tab: 'all',
          offset,
          limit: 2,
          asOf,
        });
      const first = await page(0);
      const last = (await page(4)).items[0];
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET replied_at = clock_timestamp()
          WHERE id = $1`,
        [last.id],
      );
      const rest = [
        await page(2, first.asOf),
        await page(4, first.asOf),
      ].flatMap((p) => p.items);
      const ids = [...first.items, ...rest].map((p) => p.id);
      expect(new Set(ids).size).toBe(5);
      expect(ids[4]).toBe(last.id);
      // Asked afresh, who replied comes first.
      const fresh = await page(0, new Date(Date.now() + 5_000).toISOString());
      expect(fresh.items[0].id).toBe(last.id);

      const { body } = await w.report.resultsCsv(w.workspaceId, id, {
        tab: 'all',
        q: last.phone,
      });
      expect(body.trim().split('\r\n')).toHaveLength(2);
    }));

  it('a campaign planned for one of the coming days shares that day', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 3);
      const friday = await seedReady(w, 2, { from: 50 });
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET planned_on = planned_on + 2
          WHERE campaign_id = $1 AND phone_e164 = $2`,
        [id, phoneOf(0)],
      );
      await w.client.query(
        `UPDATE campaigns SET status = 'scheduled', name = 'Friday special' WHERE id = $1`,
        [friday],
      );
      await w.client.query(
        `UPDATE whatsapp_campaigns SET planned_people = 2, start_at = now() + interval '2 days'
          WHERE campaign_id = $1`,
        [friday],
      );
      const report = await w.report.report(w.workspaceId, id);
      expect(report.days.map((d) => [d.waiting, d.others])).toEqual([
        [2, 0],
        [1, 2],
      ]);
      expect(report.sharing).toEqual([
        { campaignId: friday, name: 'Friday special', people: 2 },
      ]);
    }));

  it('a pause says which one it is, who stopped, and what came before', () =>
    withRunWorld(async (w) => {
      // Three of the four got another campaign two days before.
      const before = await launch(w, 3, 50);
      await w.drain();
      await age(w, before, 2);
      for (const n of [0, 1, 2]) {
        await w.client.query(
          `UPDATE whatsapp_campaign_recipients SET phone_e164 = $2
            WHERE campaign_id = $1 AND phone_e164 = $3`,
          [before, phoneOf(n), phoneOf(n + 50)],
        );
      }
      const id = await launch(w, 4);
      await w.drain();
      const calm = await w.report.report(w.workspaceId, id);
      expect(calm.pause).toBeNull();

      await w.client.query(
        `UPDATE whatsapp_message_templates t
            SET status = 'PAUSED', pause_reason = 'FIRST_PAUSE', paused_until = now() + interval '3 hours'
           FROM whatsapp_campaign_messages m
          WHERE m.campaign_id = $1 AND t.id = m.template_id`,
        [id],
      );
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET stopped_at = now()
          WHERE campaign_id = $1 AND phone_e164 = $2`,
        [id, phoneOf(0)],
      );
      await w.runs.pause(id, { reason: 'template_paused' });
      const { pause, events } = await w.report.report(w.workspaceId, id);
      expect(pause).toMatchObject({
        reason: 'template_paused',
        nth: 1,
        earlierMessage: { people: 3, days: 2 },
      });
      expect(pause?.until).not.toBeNull();
      expect(pause?.firstStopAt).not.toBeNull();
      expect(events[events.length - 1]).toMatchObject({
        type: 'paused',
        data: { reason: 'template_paused', waiting: 0 },
        told: [],
      });
    }));

  it('an event names who was told about it', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      const eventId = await recordEvent(w.db, id, 'paused', { waiting: 1 });
      await noteTold(w.db, eventId, [w.ownerId]);
      const { events } = await w.report.report(w.workspaceId, id);
      expect(events).toHaveLength(1);
      expect(events[0].data).toEqual({ waiting: 1 });
      expect(events[0].told.map((u) => u.id)).toEqual([w.ownerId]);
    }));

  it('the Inbox lists exactly the replies the report counts as waiting', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 3);
      await w.drain();
      const list = new ConversationListService(
        w.db,
        new ConversationPresenter(w.db),
      );
      const waiting = async () => ({
        listed: (
          await list.list(w.workspaceId, w.ownerId, {
            campaignId: id,
            campaignWaiting: true,
          } as ListConversationsQueryDto)
        ).total,
        counted: (await w.report.report(w.workspaceId, id)).replies.waiting,
      });
      const reply = (n: number, closes: string) =>
        w.client.query(
          `WITH r AS (
             UPDATE whatsapp_campaign_recipients SET replied_at = now()
              WHERE campaign_id = $1 AND phone_e164 = $2 RETURNING thread_key)
           UPDATE inbox_conversations c
              SET last_from_me = false, reply_window_closes_at = now() + $3::interval
             FROM r WHERE c.thread_key = r.thread_key`,
          [id, phoneOf(n), closes],
        );
      expect(await waiting()).toEqual({ listed: 0, counted: 0 });
      await reply(0, '5 hours');
      await reply(1, '-1 hour');
      expect(await waiting()).toEqual({ listed: 1, counted: 1 });
      await w.client.query(
        `UPDATE inbox_conversations SET last_from_me = true`,
      );
      expect(await waiting()).toEqual({ listed: 0, counted: 0 });
    }));
});
