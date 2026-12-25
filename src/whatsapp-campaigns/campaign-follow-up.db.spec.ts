import { describeInboxDb } from '../inbox/testing/inbox-db';
import { loadCampaignBriefs } from './campaign-brief';
import { nextMessage } from './sender.queries';
import { codeOf, seedTemplate, WABA } from './testing/campaign-db';
import {
  phoneOf,
  RULES,
  seedReady,
  withRunWorld,
  type RunWorld,
} from './testing/run-world';

const MINUTE = 60_000;
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

/** A campaign with a second message, 3 days after the first. */
async function seedSeries(
  w: RunWorld,
  people: number,
  over: { goesTo?: 'no_reply' | 'read_no_reply'; from?: number } = {},
): Promise<{ id: string; second: string; template: string }> {
  const id = await seedReady(w, people, { from: over.from });
  const { messages } = await w.campaigns.addMessage(w.workspaceId, id);
  const template = await seedTemplate(w, { body: 'Still open, {{1}}?' });
  await w.campaigns.setMessage(w.workspaceId, id, {
    messageId: messages[1].id,
    templateId: template,
    rules: RULES,
    goesTo: over.goesTo,
  });
  return { id, second: messages[1].id, template };
}

const launch = (w: RunWorld, id: string, people: number) =>
  w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people });

/** The minute's sweep at that moment, and all it makes the sender do. */
async function goTo(w: RunWorld, at: Date): Promise<void> {
  w.sender.now = () => at;
  await w.tick.sweep(at);
  await w.drain();
}

const mark = (
  w: RunWorld,
  id: string,
  n: number,
  set: 'delivered' | 'read' | 'replied' | 'failed',
) =>
  w.client.query(
    `UPDATE whatsapp_campaign_recipients
        SET state = CASE $3 WHEN 'failed' THEN 'failed' WHEN 'delivered' THEN 'delivered' ELSE 'read' END,
            reason = CASE $3 WHEN 'failed' THEN 'temporary' END,
            failed_at = CASE $3 WHEN 'failed' THEN now() END,
            delivered_at = CASE $3 WHEN 'failed' THEN NULL ELSE sent_at END,
            read_at = CASE WHEN $3 IN ('read', 'replied') THEN sent_at END,
            replied_at = CASE $3 WHEN 'replied' THEN sent_at END
      WHERE campaign_id = $1 AND phone_e164 = $2`,
    [id, phoneOf(n), set],
  );

const gotBy = async (w: RunWorld, messageId: string) =>
  (
    await w.client.query<{ phone: string; state: string; reason: string }>(
      `SELECT phone_e164 AS phone, state, reason FROM whatsapp_campaign_recipients
        WHERE message_id = $1 ORDER BY phone_e164`,
      [messageId],
    )
  ).rows;

describeInboxDb('A campaign with a follow-up (real Postgres)', () => {
  it('sends it days later, only to people who got the first one and stayed silent', () =>
    withRunWorld(async (w) => {
      const { id, second } = await seedSeries(w, 6);
      await launch(w, id, 6);
      await w.drain();
      await mark(w, id, 0, 'delivered');
      await mark(w, id, 1, 'read');
      await mark(w, id, 2, 'replied');
      await mark(w, id, 3, 'failed');
      // Wrote something in the chat that quotes nothing.
      await mark(w, id, 4, 'read');
      await w.client.query(
        `UPDATE inbox_conversations ic SET last_inbound_at = now() + interval '1 hour'
           FROM whatsapp_campaign_recipients r
          WHERE r.campaign_id = $1 AND r.phone_e164 = $2 AND ic.thread_key = r.thread_key`,
        [id, phoneOf(4)],
      );
      await mark(w, id, 5, 'read');
      await w.client.query(
        `INSERT INTO whatsapp_marketing_stops (waba_id, phone_e164, how) VALUES ($1, $2, 'typed')`,
        [WABA, phoneOf(5)],
      );

      await goTo(w, inDays(2));
      expect(await w.statusOf(id)).toBe('active');
      expect(await gotBy(w, second)).toEqual([]);
      const waiting = await w.report.report(
        w.workspaceId,
        id,
        undefined,
        inDays(2),
      );
      expect(waiting.messages[1]).toMatchObject({
        sent: 0,
        group: { got: 5, replied: 2, stopped: 1, notRead: 0, gets: 2 },
      });
      expect(Date.parse(waiting.nextAt!)).toBeGreaterThan(+inDays(2));
      expect(waiting.days.at(-1)).toMatchObject({ waiting: 2, followUps: 2 });

      await goTo(w, inDays(3.01));
      expect(await gotBy(w, second)).toEqual([
        { phone: phoneOf(0), state: 'sent', reason: null },
        { phone: phoneOf(1), state: 'sent', reason: null },
      ]);
      expect(w.send).toHaveBeenCalledTimes(8);
      await goTo(w, inDays(3.02));
      expect(w.send).toHaveBeenCalledTimes(8);

      const report = await w.report.report(w.workspaceId, id);
      expect(report.messages.map((m) => m.sent)).toEqual([5, 2]);
      expect(report).toMatchObject({
        people: { reached: 7 },
        peopleReached: 5,
      });
      expect(await w.statusOf(id)).toBe('completed');
      expect(w.news.at(-1)?.news).toEqual({ kind: 'finished', people: 5 });
      const brief = (await loadCampaignBriefs(w.db, [id])).get(id);
      expect(brief?.progress).toMatchObject({ reached: 7, peopleReached: 5 });

      const results = await w.report.results(w.workspaceId, id, {
        tab: 'all',
        offset: 0,
        limit: 50,
        messageId: second,
      });
      expect(results.items.map((p) => p.position)).toEqual([2, 2]);
      const csv = await w.report.resultsCsv(w.workspaceId, id, { tab: 'all' });
      expect(csv.body.split('\r\n')[0]).toContain('Message');
    }));

  it('"read it" waits for the read, and does not keep the campaign open for good', () =>
    withRunWorld(async (w) => {
      const { id, second } = await seedSeries(w, 3, {
        goesTo: 'read_no_reply',
      });
      await launch(w, id, 3);
      await w.drain();
      await mark(w, id, 0, 'read');
      await mark(w, id, 1, 'delivered');
      await goTo(w, inDays(3.01));
      expect((await gotBy(w, second)).map((p) => p.phone)).toEqual([
        phoneOf(0),
      ]);
      const report = await w.report.report(
        w.workspaceId,
        id,
        undefined,
        inDays(3.02),
      );
      expect(report.messages[1].group).toMatchObject({
        got: 2,
        notRead: 1,
        gets: 1,
      });
      await goTo(w, inDays(3.02));
      expect(await w.statusOf(id)).toBe('completed');
    }));

  it('asks again right before sending: an answer in between is an answer', () =>
    withRunWorld(async (w) => {
      const { id, second } = await seedSeries(w, 2);
      await launch(w, id, 2);
      await w.drain();
      await mark(w, id, 0, 'read');
      await mark(w, id, 1, 'read');
      const at = inDays(3.01);
      w.sender.now = () => at;
      await w.tick.sweep(at);
      expect((await gotBy(w, second)).map((p) => p.state)).toEqual([
        'waiting',
        'waiting',
      ]);
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients r SET replied_at = now()
           FROM whatsapp_campaign_messages m
          WHERE m.id = r.message_id AND m.position = 1 AND r.campaign_id = $1
            AND r.phone_e164 = $2`,
        [id, phoneOf(0)],
      );
      await w.drain();
      expect(await gotBy(w, second)).toEqual([
        { phone: phoneOf(0), state: 'skipped', reason: 'replied' },
        { phone: phoneOf(1), state: 'sent', reason: null },
      ]);
    }));

  it('new people come before follow-ups of an older campaign', () =>
    withRunWorld(async (w) => {
      const { id } = await seedSeries(w, 1);
      await launch(w, id, 1);
      await w.drain();
      await mark(w, id, 0, 'read');
      const at = inDays(3.01);
      await w.tick.sweep(at);
      const fresh = await seedReady(w, 1, { from: 5 });
      await launch(w, fresh, 1);
      expect(await nextMessage(w.db, w.channelId, [])).toMatchObject({
        id: fresh,
      });
    }));

  it('a pause names its message, and the change is made to that one', () =>
    withRunWorld(async (w) => {
      const { id, second, template } = await seedSeries(w, 1);
      await launch(w, id, 1);
      await w.drain();
      await mark(w, id, 0, 'read');
      await w.client.query(
        `UPDATE whatsapp_message_templates SET status = 'PAUSED' WHERE id = $1`,
        [template],
      );
      await goTo(w, inDays(3.01));
      expect(await w.statusOf(id)).toBe('paused');
      const { pause } = await w.report.report(w.workspaceId, id);
      expect(pause).toMatchObject({
        reason: 'template_paused',
        messageId: second,
      });
      expect(await codeOf(resume(w, id))).toBe('NOT_READY');

      const other = await seedTemplate(w);
      await w.lifecycle.changeRest(w.workspaceId, w.ownerId, id, {
        templateId: other,
        rules: RULES,
      });
      const { messages } = await w.campaigns.get(w.workspaceId, id);
      expect(messages[1].template?.id).toBe(other);
      expect(messages[0].template?.id).not.toBe(other);
      await resume(w, id);
      await goTo(w, inDays(3.02));
      expect((await gotBy(w, second))[0].state).toBe('sent');
    }));

  it('a stopped one stays stopped, also after trying someone again', () =>
    withRunWorld(async (w) => {
      const { id, second } = await seedSeries(w, 2);
      await launch(w, id, 2);
      await w.drain();
      await mark(w, id, 0, 'read');
      await mark(w, id, 1, 'failed');
      await w.lifecycle.stop(w.workspaceId, w.ownerId, id);
      await goTo(w, inDays(4));
      expect(await w.statusOf(id)).toBe('completed');
      const ended = await w.report.report(
        w.workspaceId,
        id,
        undefined,
        inDays(4),
      );
      expect(ended.messages[1].group).toMatchObject({
        got: 1,
        other: 1,
        gets: 0,
      });
      await w.lifecycle.retry(w.workspaceId, w.ownerId, id);
      await goTo(w, inDays(4));
      await goTo(w, inDays(8));
      expect(await gotBy(w, second)).toEqual([]);
      expect(await w.statusOf(id)).toBe('completed');
      expect(w.send).toHaveBeenCalledTimes(3);
    }));

  it('trying someone again weeks later wakes up nobody else', () =>
    withRunWorld(async (w) => {
      const { id, second } = await seedSeries(w, 2, {
        goesTo: 'read_no_reply',
      });
      await launch(w, id, 2);
      await w.drain();
      await mark(w, id, 0, 'delivered');
      await mark(w, id, 1, 'failed');
      await goTo(w, inDays(3.01));
      expect(await w.statusOf(id)).toBe('completed');
      // Read long after their turn.
      await mark(w, id, 0, 'read');
      const groupAt = async (at: Date) =>
        (await w.report.report(w.workspaceId, id, undefined, at)).messages[1]
          .group;
      expect(await groupAt(inDays(59))).toMatchObject({ notRead: 1, gets: 0 });

      await w.lifecycle.retry(w.workspaceId, w.ownerId, id, inDays(60));
      await goTo(w, inDays(60.001));
      expect(await gotBy(w, second)).toEqual([]);
      expect(w.send).toHaveBeenCalledTimes(3);
      await mark(w, id, 1, 'read');
      await goTo(w, inDays(63.01));
      expect(await gotBy(w, second)).toEqual([
        { phone: phoneOf(1), state: 'sent', reason: null },
      ]);
      expect(await groupAt(inDays(63.02))).toMatchObject({
        notRead: 1,
        gets: 1,
      });
    }));

  it('a stop holds back every kind of follow-up, also one already in line', () =>
    withRunWorld(async (w) => {
      const { id, second } = await seedSeries(w, 1);
      await w.campaigns.setMessage(w.workspaceId, id, {
        messageId: second,
        templateId: await seedTemplate(w, { category: 'UTILITY' }),
        rules: RULES,
      });
      await launch(w, id, 1);
      await w.drain();
      await mark(w, id, 0, 'read');
      const at = inDays(3.01);
      w.sender.now = () => at;
      await w.tick.sweep(at);
      expect((await gotBy(w, second))[0].state).toBe('waiting');
      await w.client.query(
        `INSERT INTO whatsapp_marketing_stops (waba_id, phone_e164, how) VALUES ($1, $2, 'manual')`,
        [WABA, phoneOf(0)],
      );
      await w.drain();
      expect(await gotBy(w, second)).toEqual([
        { phone: phoneOf(0), state: 'skipped', reason: 'stopped' },
      ]);
    }));

  it('drafts: up to five, removed in the middle, and never with a repeat', () =>
    withRunWorld(async (w) => {
      const { id, second } = await seedSeries(w, 2);
      for (let i = 0; i < 3; i += 1) {
        await w.campaigns.addMessage(w.workspaceId, id);
      }
      expect(await codeOf(w.campaigns.addMessage(w.workspaceId, id))).toBe(
        'TOO_MANY_MESSAGES',
      );
      expect(
        await codeOf(
          w.campaigns.update(w.workspaceId, id, { sendMode: 'repeat' }),
        ),
      ).toBe('SERIES_OR_REPEAT');
      const before = await w.campaigns.get(w.workspaceId, id);
      expect(
        await codeOf(
          w.campaigns.removeMessage(w.workspaceId, id, before.messages[0].id),
        ),
      ).toBe('FIRST_MESSAGE_STAYS');
      const after = await w.campaigns.removeMessage(w.workspaceId, id, second);
      expect(after.messages.map((m) => [m.id, m.position])).toEqual(
        [0, 2, 3, 4].map((at, i) => [before.messages[at].id, i + 1]),
      );
      // The rest have no message chosen.
      expect(await codeOf(launch(w, id, 2))).toBe('NOT_READY');
      const copy = await w.campaigns.duplicate(w.workspaceId, w.ownerId, id);
      expect(copy.messages[1]).toMatchObject({
        gapDays: 3,
        goesTo: 'no_reply',
      });
    }));

  it('a scheduled one takes only a finished follow-up', () =>
    withRunWorld(async (w) => {
      const by = { canBroadcast: true };
      const id = await seedReady(w, 1);
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'later',
        startAt: inDays(1).toISOString(),
      });
      await launch(w, id, 1);
      const template = await seedTemplate(w);
      const add = (i: Parameters<typeof w.campaigns.addMessage>[3]) =>
        w.campaigns.addMessage(w.workspaceId, id, by, i);
      expect(await codeOf(add({}))).toBe('NOT_READY');
      expect(await codeOf(add({ templateId: template }))).toBe('NOT_READY');
      const saved = await add({
        templateId: template,
        rules: RULES,
        gapDays: 5,
        goesTo: 'read_no_reply',
      });
      expect(saved.messages[1]).toMatchObject({
        gapDays: 5,
        goesTo: 'read_no_reply',
        template: { id: template },
        rules: RULES,
      });
      expect(
        await codeOf(
          w.campaigns.setMessage(
            w.workspaceId,
            id,
            {
              messageId: saved.messages[1].id,
              templateId: null,
              rules: { blanks: [] },
            },
            by,
          ),
        ),
      ).toBe('NOT_READY');
    }));

  it('a message everyone has got no longer stops "Continue"', () =>
    withRunWorld(async (w) => {
      const { id } = await seedSeries(w, 1);
      await launch(w, id, 1);
      await w.drain();
      await mark(w, id, 0, 'read');
      await w.lifecycle.pause(w.workspaceId, w.ownerId, id);
      await w.client.query(
        `UPDATE whatsapp_message_templates t SET status = 'DISABLED'
           FROM whatsapp_campaign_messages m
          WHERE m.campaign_id = $1 AND m.position = 1 AND t.id = m.template_id`,
        [id],
      );
      const { problems } = await w.ready.ready(w.workspaceId, id);
      expect(problems).toEqual([]);
      await resume(w, id);
      expect(await w.statusOf(id)).toBe('active');
    }));

  it('plans for the worst: nobody replies, everyone gets both', () =>
    withRunWorld(async (w) => {
      const { id } = await seedSeries(w, 4);
      const s = await w.audience.summary(w.workspaceId, id);
      expect(s.messages.map((m) => m.people)).toEqual([4, 4]);
      expect(s.costUpTo).toBeCloseTo(2 * s.cost!.usd, 4);
      expect(s.plan?.days.map((d) => [d.people, d.followUps])).toEqual([
        [4, 0],
        [0, 0],
        [0, 0],
        [4, 4],
      ]);
      await launch(w, id, 4);
      await w.drain();
      const brief = (await loadCampaignBriefs(w.db, [id])).get(id);
      expect(brief?.messageCount).toBe(2);
      expect(Date.parse(brief!.nextAt!)).toBeGreaterThan(+inDays(3) - MINUTE);
    }));
});

const resume = (w: RunWorld, id: string) =>
  w.lifecycle.resume(w.workspaceId, w.ownerId, id, {});
