import { describeInboxDb, seedItem } from '../inbox/testing/inbox-db';
import { ConversationSyncService } from '../inbox/conversations/services/conversation-sync.service';
import { loadCampaign } from './campaign.repository';
import { codeOf, WABA } from './testing/campaign-db';
import {
  phoneOf,
  seconds,
  seedReady,
  webhook,
  withRunWorld,
  type RunWorld,
} from './testing/run-world';

const digits = (n: number) => phoneOf(n).slice(1);

const sent = async (w: RunWorld, people: number) => {
  const id = await seedReady(w, people);
  await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people });
  await w.drain();
  return id;
};

const receipt = async (
  w: RunWorld,
  statuses: { id: string; status: string; code?: number; tag?: string }[],
  to = digits(0),
) =>
  w.signals.apply(
    await webhook(w, {
      statuses: statuses.map(({ id, status, code, tag }) => ({
        id,
        status,
        timestamp: seconds(),
        recipient_id: to,
        ...(tag ? { biz_opaque_callback_data: tag } : {}),
        ...(code ? { errors: [{ code }] } : {}),
      })),
    }),
  );

let nth = 0;
const say = async (w: RunWorld, n: number, text: string) => {
  const id = `in.${(nth += 1)}`;
  await w.signals.apply(
    await webhook(w, {
      messages: [
        {
          id,
          from: digits(n),
          timestamp: seconds(),
          type: 'text',
          text: { body: text },
        },
      ],
    }),
  );
  return id;
};

const personOf = async (w: RunWorld, id: string, n: number) =>
  (await w.people(id)).find((p) => p.phone === phoneOf(n))!;

describeInboxDb('What Meta tells us after sending (real Postgres)', () => {
  it('receipts only move forward, in any order and any number of times', () =>
    withRunWorld(async (w) => {
      const id = await sent(w, 1);
      const { meta } = await personOf(w, id, 0);
      await receipt(w, [{ id: meta!, status: 'read' }]);
      await receipt(w, [
        { id: meta!, status: 'delivered' },
        { id: meta!, status: 'sent' },
        { id: meta!, status: 'failed', code: 131026 },
      ]);
      expect((await personOf(w, id, 0)).state).toBe('read');
      const { people, cost, readByHour } = await w.report.report(
        w.workspaceId,
        id,
      );
      expect(people).toMatchObject({ delivered: 1, read: 1, failed: 0 });
      expect(cost.usd).toBeGreaterThan(0);
      expect(readByHour.reduce((a, b) => a + b, 0)).toBe(1);

      // Read again half an hour later, while the messages are young.
      await w.client.query(`UPDATE whatsapp_campaigns SET clicks_at = NULL`);
      const { wa } = await loadCampaign(w.db, w.workspaceId, id);
      await w.report.refreshClicks(w.workspaceId, id, wa);
      const later = await w.report.report(w.workspaceId, id);
      expect(later.clicks).toBe(3);
      expect(later.cost.perClick).toBeCloseTo(cost.usd / 3, 3);

      // Another campaign with the same message can't be told apart from then
      // on; what was read before stays.
      const copy = await w.campaigns.duplicate(w.workspaceId, w.ownerId, id);
      await w.campaigns.update(w.workspaceId, copy.id, { sendMode: 'now' });
      await w.lifecycle.launch(w.workspaceId, w.ownerId, copy.id, {
        people: 1,
      });
      await w.drain();
      await w.client.query(`UPDATE whatsapp_campaigns SET clicks_at = NULL`);
      await w.report.refreshClicks(w.workspaceId, id, wa);
      expect((await w.report.report(w.workspaceId, id)).clicks).toBe(3);
    }));

  it('a receipt finds a message whose answer we never got, by its tag', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people: 1 });
      w.send.mockRejectedValueOnce(new Error('socket hang up'));
      await w.drain();
      const { id: tag, state } = await personOf(w, id, 0);
      expect(state).toBe('checking');
      await receipt(w, [{ id: 'late.1', status: 'delivered', tag }]);
      expect(await personOf(w, id, 0)).toMatchObject({
        state: 'delivered',
        meta: 'late.1',
      });
      // The sweep puts it in the Inbox.
      await w.tick.sweep(new Date(Date.now() + 5 * 60_000));
      expect((await personOf(w, id, 0)).thread_key).not.toBeNull();
    }));

  it('a failed receipt: once more for a passing fault, never for a dead number', () =>
    withRunWorld(async (w) => {
      const id = await sent(w, 3);
      const metas = await Promise.all(
        [0, 1, 2].map(async (n) => (await personOf(w, id, n)).meta!),
      );
      const [tag] = [(await personOf(w, id, 0)).id];
      const first = { id: metas[0], status: 'failed', code: 131000, tag };
      await receipt(w, [first]);
      await receipt(w, [{ id: metas[1], status: 'failed', code: 131026 }]);
      await receipt(w, [{ id: metas[2], status: 'failed', code: 131050 }]);
      expect(await personOf(w, id, 0)).toMatchObject({
        state: 'waiting',
        meta: null,
        attempts: 1,
      });
      // "sent" of the message that failed comes late: it must not end the retry.
      await receipt(w, [{ id: metas[0], status: 'sent', tag }]);
      expect((await personOf(w, id, 0)).state).toBe('waiting');
      expect(await personOf(w, id, 1)).toMatchObject({
        state: 'failed',
        reason: 'not_on_whatsapp',
      });
      const stops = await w.client.query<{ phone_e164: string; how: string }>(
        `SELECT phone_e164, how FROM whatsapp_marketing_stops`,
      );
      expect(stops.rows).toEqual([{ phone_e164: phoneOf(2), how: 'meta' }]);

      const report = await w.report.report(w.workspaceId, id);
      expect(report.notDelivered).toEqual([
        {
          reason: 'not_on_whatsapp',
          people: 1,
          canRetry: false,
          retryFrom: null,
          retryLater: 0,
        },
        {
          reason: 'opted_out',
          people: 1,
          canRetry: false,
          retryFrom: null,
          retryLater: 0,
        },
      ]);
    }));

  it('a payment refused after sending pauses the campaign and keeps the person', () =>
    withRunWorld(async (w) => {
      const id = await sent(w, 1);
      const { meta } = await personOf(w, id, 0);
      await receipt(w, [{ id: meta!, status: 'failed', code: 131042 }]);
      expect(await w.statusOf(id)).toBe('paused');
      expect(await personOf(w, id, 0)).toMatchObject({
        state: 'waiting',
        attempts: 0,
      });
    }));

  it('replies: counted, "stop" obeyed and undone, "not interested" asked about', () =>
    withRunWorld(async (w) => {
      const id = await sent(w, 3);
      await say(w, 0, 'How much is it?');
      const stopId = await say(w, 1, 'STOP');
      const maybeId = await say(w, 2, 'not interested');
      expect((await personOf(w, id, 0)).replied_at).not.toBeNull();
      expect((await personOf(w, id, 1)).stopped_at).not.toBeNull();
      expect((await personOf(w, id, 2)).stopped_at).toBeNull();

      // The chat each of them is in.
      const chat = async (n: number) => {
        const { thread_key } = await personOf(w, id, n);
        const r = await w.client.query<{ id: string }>(
          `SELECT id FROM inbox_conversations WHERE thread_key = $1`,
          [thread_key],
        );
        return r.rows[0].id;
      };
      const stopped = await w.offers.get(w.workspaceId, await chat(1));
      expect(stopped.stop).toMatchObject({
        how: 'typed',
        messageId: stopId,
        canUndo: true,
      });
      expect(
        (await w.offers.set(w.workspaceId, await chat(1), true)).stop,
      ).toBeNull();
      expect((await personOf(w, id, 1)).stopped_at).toBeNull();

      const { questions } = await w.offers.get(w.workspaceId, await chat(2));
      expect(questions).toEqual([
        { id: expect.any(String) as string, messageId: maybeId },
      ]);
      await w.offers.answer(w.workspaceId, w.ownerId, questions[0].id, 'stop');
      expect((await personOf(w, id, 2)).stopped_at).not.toBeNull();

      // Turned off inside WhatsApp: only they can turn it on again.
      const prefer = (value: string) =>
        w.signals.apply({
          object: 'whatsapp_business_account',
          entry: [
            {
              id: WABA,
              changes: [
                {
                  field: 'user_preferences',
                  value: {
                    user_preferences: [
                      {
                        wa_id: digits(0),
                        category: 'marketing_messages',
                        value,
                        timestamp: seconds(new Date(Date.now() + 1000)),
                      },
                    ],
                  },
                },
              ],
            },
          ],
        });
      await prefer('stop');
      expect(
        await codeOf(w.offers.set(w.workspaceId, await chat(0), true)),
      ).toBe('STOPPED_IN_WHATSAPP');
      await prefer('resume');
      expect(
        (await w.offers.get(w.workspaceId, await chat(0))).stop,
      ).toBeNull();

      // An answer nobody has written back to waits, and has its words shown.
      const at = new Date(Date.now() + 2000);
      const { thread_key } = await personOf(w, id, 0);
      const [, pnid, waId] = thread_key!.split(':');
      await seedItem(w.client, {
        workspaceId: w.workspaceId,
        channelId: w.channelId,
        platform: 'whatsapp',
        type: 'dm',
        conversationId: `${pnid}:${waId}`,
        text: 'How much is it?',
        platformCreatedAt: at,
      });
      await new ConversationSyncService(w.db, {
        conversationChanged: () => undefined,
        countsChanged: () => undefined,
        timelineChanged: () => undefined,
      } as never).syncThread(
        w.workspaceId,
        thread_key!,
        { kind: 'refresh' },
        at,
        {
          isQuiet: true,
        },
      );
      const report = await w.report.report(w.workspaceId, id);
      expect(report.replies.waiting).toBe(1);
      expect(report.replies.firstClosesAt).not.toBeNull();
      const replied = await w.report.results(w.workspaceId, id, {
        tab: 'replied',
        q: 'p0',
        offset: 0,
        limit: 10,
      });
      expect(replied).toMatchObject({
        total: 1,
        items: [{ phone: phoneOf(0), reply: 'How much is it?' }],
      });
      expect(
        (
          await w.report.resultsCsv(w.workspaceId, id, { tab: 'stopped' })
        ).body.split('\r\n'),
      ).toHaveLength(3);
    }));

  it('four stops among the first people pause the campaign, once', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 14);
      await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people: 14 });
      let batches = 0;
      await w.sender.run(w.channelId, () => (batches += 1) > 1);
      const got = (await w.people(id))
        .filter((p) => p.state === 'sent')
        .map((p) => Number(p.phone.slice(-3)));
      for (const n of got.slice(0, 3)) await say(w, n, 'stop');
      expect(await w.statusOf(id)).toBe('active');
      await say(w, got[3], 'Band karo');
      expect(await w.statusOf(id)).toBe('paused');
      await w.lifecycle.resume(w.workspaceId, w.ownerId, id, {});
      await say(w, got[4], 'unsubscribe');
      expect(await w.statusOf(id)).toBe('active');
    }));
});
