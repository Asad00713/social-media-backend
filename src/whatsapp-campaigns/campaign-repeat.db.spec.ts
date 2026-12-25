import type { Repeat } from '../drizzle/schema/whatsapp-campaigns.schema';
import { describeInboxDb } from '../inbox/testing/inbox-db';
import { addDays } from '../planner/lib/workspace-time';
import { loadCampaignBriefs } from './campaign-brief';
import { codeOf, seedPerson, seedTemplate } from './testing/campaign-db';
import {
  phoneOf,
  RULES,
  seedReady,
  withRunWorld,
  type RunWorld,
} from './testing/run-world';
import type { MessageRules } from './types/message-rules';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The workspace's zone is UTC. The first time is tomorrow at noon or later. */
const today = new Date().toISOString().slice(0, 10);
const firstDay = addDays(today, 2);
const weekday = new Date(`${firstDay}T00:00:00Z`).getUTCDay();
const timeNo = (n: number) =>
  new Date(Date.parse(`${addDays(firstDay, (n - 1) * 7)}T12:00:00Z`));

const weekly = (times: number): Repeat => ({
  every: 'week',
  weekday,
  time: '12:00',
  until: addDays(firstDay, (times - 1) * 7),
});

const special = (text: string): MessageRules => ({
  blanks: [{ component: 'BODY', key: '1', rule: { from: 'same', text } }],
});

async function seedRepeat(
  w: RunWorld,
  people: number,
  times: number,
): Promise<string> {
  const id = await seedReady(w, people);
  await w.campaigns.update(w.workspaceId, id, {
    sendMode: 'repeat',
    repeat: weekly(times),
  });
  await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people });
  return id;
}

async function goTo(w: RunWorld, at: Date): Promise<void> {
  w.sender.now = () => at;
  await w.tick.sweep(at);
  await w.drain();
}

const after = (at: Date, ms: number) => new Date(at.getTime() + ms);
const list = (w: RunWorld, id: string) => w.times.list(w.workspaceId, id);
const statesOf = async (w: RunWorld, id: string) =>
  (await list(w, id)).items.map((t) => t.state);
const words = (w: RunWorld) =>
  w.send.mock.calls.map(
    (c) =>
      (c[2].components[0] as { parameters: { text: string }[] }).parameters[0]
        .text,
  );

describeInboxDb('A campaign that repeats (real Postgres)', () => {
  it('goes every time to whoever is in the lists then, and ends after the last', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 2, 2);
      expect(await w.statusOf(id)).toBe('scheduled');
      expect(await list(w, id)).toMatchObject({
        total: 2,
        items: [{ number: 1, state: 'next' }],
        later: [{ number: 2 }],
      });
      expect(
        await codeOf(
          w.lifecycle.sendNow(w.workspaceId, w.ownerId, id, { people: 2 }),
        ),
      ).toBe('SENDS_REPEATEDLY');
      await goTo(w, after(timeNo(1), -HOUR));
      expect(w.send).not.toHaveBeenCalled();

      await goTo(w, after(timeNo(1), 1000));
      await goTo(w, after(timeNo(1), 61_000));
      expect(w.send).toHaveBeenCalledTimes(2);
      expect(await statesOf(w, id)).toEqual(['sent', 'next']);
      expect(await w.statusOf(id)).toBe('active');

      const tag = await w.client.query<{ tag: string }>(
        `SELECT tag FROM whatsapp_campaign_sources WHERE campaign_id = $1`,
        [id],
      );
      await seedPerson(w, { phone: phoneOf(9), tags: [tag.rows[0].tag] });
      await goTo(w, after(timeNo(1), DAY));
      expect(await w.statusOf(id)).toBe('active');

      await goTo(w, after(timeNo(2), 1000));
      expect(w.send).toHaveBeenCalledTimes(5);
      await goTo(w, after(timeNo(2), 5 * 60_000));
      expect(await w.statusOf(id)).toBe('completed');
      expect(w.news.at(-1)?.news).toEqual({ kind: 'finished', people: 3 });

      const { items } = await list(w, id);
      expect(items.map((t) => t.people?.reached)).toEqual([2, 3]);
      const whole = await w.report.report(w.workspaceId, id);
      expect(whole).toMatchObject({ people: { reached: 5 }, peopleReached: 3 });
      const one = await w.report.report(w.workspaceId, id, items[1].id);
      expect(one).toMatchObject({
        people: { reached: 3 },
        time: { number: 2 },
        clicks: null,
      });
      const brief = (await loadCampaignBriefs(w.db, [id])).get(id);
      expect(brief?.progress?.total).toBe(3);
    }));

  it('one time can be left out, and brought back until it has passed', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 2);
      const [first] = (await list(w, id)).items;
      const skip = () => w.times.skip(w.workspaceId, w.ownerId, id, first.id);
      await skip();
      expect(await codeOf(skip())).toBe('TIME_PASSED');
      expect(await statesOf(w, id)).toEqual(['skipped', 'next']);
      expect((await w.campaigns.get(w.workspaceId, id)).startAt).toBe(
        timeNo(2).toISOString(),
      );
      await w.times.restore(w.workspaceId, w.ownerId, id, first.id);
      expect(await statesOf(w, id)).toEqual(['next', 'planned']);
      await skip();
      await goTo(w, after(timeNo(1), 1000));
      expect(w.send).not.toHaveBeenCalled();
      expect(
        await codeOf(
          w.times.restore(
            w.workspaceId,
            w.ownerId,
            id,
            first.id,
            after(timeNo(1), 1000),
          ),
        ),
      ).toBe('TIME_PASSED');
      await goTo(w, after(timeNo(2), 1000));
      expect(w.send).toHaveBeenCalledTimes(1);
    }));

  it('ends by itself when every time was left out', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 1);
      const [first] = (await list(w, id)).items;
      await w.times.skip(w.workspaceId, w.ownerId, id, first.id);
      await goTo(w, after(timeNo(1), -HOUR));
      expect(await w.statusOf(id)).toBe('scheduled');
      await goTo(w, after(timeNo(1), 1000));
      expect(await w.statusOf(id)).toBe('completed');
    }));

  it('other words for one time are the words of the next ones too', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 3);
      const set = (runId: string, rules: MessageRules | null) =>
        w.times.setRules(w.workspaceId, w.ownerId, id, runId, rules);
      const [first] = (await list(w, id)).items;
      expect(await codeOf(set(first.id, { blanks: [] }))).toBe('NOT_READY');
      await set(first.id, special('Biryani'));
      expect((await list(w, id)).items[0].isChanged).toBe(true);
      await goTo(w, after(timeNo(1), 1000));
      expect(await codeOf(set(first.id, special('Late')))).toBe('TIME_PASSED');
      await goTo(w, after(timeNo(2), 1000));
      const third = (await list(w, id)).items[2];
      await set(third.id, special('Karahi'));
      await goTo(w, after(timeNo(3), 1000));
      expect(words(w)).toEqual(['Biryani', 'Biryani', 'Karahi']);
      expect((await list(w, id)).items.map((t) => t.rules)).toEqual(
        ['Biryani', 'Biryani', 'Karahi'].map(special),
      );
    }));

  it('a time that passed while paused is not sent late; the next one is', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 3);
      await goTo(w, after(timeNo(1), 1000));
      await w.lifecycle.pause(w.workspaceId, w.ownerId, id);
      await goTo(w, after(timeNo(2), 1000));
      expect(w.send).toHaveBeenCalledTimes(1);
      const later = after(timeNo(2), 2 * DAY);
      await w.lifecycle.resume(w.workspaceId, w.ownerId, id, {}, later);
      expect(await statesOf(w, id)).toEqual(['sent', 'missed', 'next']);
      await goTo(w, later);
      expect(w.send).toHaveBeenCalledTimes(1);
      await goTo(w, after(timeNo(3), 1000));
      expect(w.send).toHaveBeenCalledTimes(2);
    }));

  it('the same day is not too late', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 2);
      await goTo(w, after(timeNo(1), 5 * HOUR));
      expect(w.send).toHaveBeenCalledTimes(1);
      expect(await statesOf(w, id)).toEqual(['sent', 'next']);
    }));

  it('nobody to send to: that time is passed over and people are told', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 2);
      await w.client.query(
        `UPDATE contacts SET tags = '{}' WHERE workspace_id = $1`,
        [w.workspaceId],
      );
      await goTo(w, after(timeNo(1), 1000));
      expect(await statesOf(w, id)).toEqual(['nobody', 'next']);
      expect(w.news.at(-1)?.news).toMatchObject({
        kind: 'skipped_time',
        reason: 'nobody',
      });
    }));

  it('whoever is still waiting when the next one starts gets only that one', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 2, 2);
      w.sender.now = () => after(timeNo(1), 1000);
      await w.tick.sweep(after(timeNo(1), 1000));
      await goTo(w, after(timeNo(2), 1000));
      expect(w.send).toHaveBeenCalledTimes(2);
      const reasons = (await w.people(id)).map((p) => p.reason);
      expect(reasons.filter((r) => r === 'next_time')).toHaveLength(2);
    }));

  it('reminds once, a day before, unless that time was already changed', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 3);
      const reminders = () =>
        w.news.filter((n) => n.news.kind === 'next_time').length;
      // Launched less than two days before: its words are fresh.
      await w.client.query(
        `UPDATE campaigns SET launched_at = $2 WHERE id = $1`,
        [id, after(timeNo(1), -40 * HOUR)],
      );
      await goTo(w, after(timeNo(1), -20 * HOUR));
      expect(reminders()).toBe(0);
      await goTo(w, after(timeNo(1), 1000));
      await goTo(w, after(timeNo(2), -30 * HOUR));
      expect(reminders()).toBe(0);
      await goTo(w, after(timeNo(2), -20 * HOUR));
      await goTo(w, after(timeNo(2), -19 * HOUR));
      expect(reminders()).toBe(1);
      await goTo(w, after(timeNo(2), 1000));
      const third = (await list(w, id)).items[2];
      await w.times.setRules(
        w.workspaceId,
        w.ownerId,
        id,
        third.id,
        special('New'),
      );
      await goTo(w, after(timeNo(3), -20 * HOUR));
      expect(reminders()).toBe(1);
    }));

  it('many more people than confirmed: it asks, and goes on with a yes', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 2);
      await w.client.query(
        `UPDATE whatsapp_campaigns SET planned_people = -100 WHERE campaign_id = $1`,
        [id],
      );
      const at = after(timeNo(1), 1000);
      await goTo(w, at);
      expect(await w.statusOf(id)).toBe('paused');
      const resume = (people?: number) =>
        w.lifecycle.resume(w.workspaceId, w.ownerId, id, { people }, at);
      expect(await codeOf(resume())).toBe('PEOPLE_CHANGED');
      await resume(1);
      await w.drain();
      expect(w.send).toHaveBeenCalledTimes(1);
    }));

  it('can be edited or cancelled before it starts, and ended after', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 2);
      const by = { canBroadcast: true };
      expect(
        await codeOf(
          w.campaigns.update(
            w.workspaceId,
            id,
            { repeat: { ...weekly(2), until: addDays(today, 500) } },
            by,
          ),
        ),
      ).toBe('REPEAT_END');
      const edited = await w.campaigns.update(
        w.workspaceId,
        id,
        { repeat: { ...weekly(4), time: '15:30' } },
        by,
      );
      expect(edited.nextAt).toBe(after(timeNo(1), 3.5 * HOUR).toISOString());
      expect((await list(w, id)).total).toBe(4);
      await w.lifecycle.cancel(w.workspaceId, w.ownerId, id);
      expect(await w.campaigns.get(w.workspaceId, id)).toMatchObject({
        status: 'draft',
        nextAt: null,
        sendMode: 'repeat',
      });

      const { updatedAt } = await w.campaigns.get(w.workspaceId, id);
      await w.lifecycle.launch(w.workspaceId, w.ownerId, id, {
        people: 1,
        updatedAt,
      });
      await goTo(w, after(timeNo(1), 4 * HOUR));
      expect(w.send).toHaveBeenCalledTimes(1);
      await w.lifecycle.stop(w.workspaceId, w.ownerId, id);
      expect(await list(w, id)).toMatchObject({
        items: [{ state: 'sent' }],
        later: [],
      });
      await goTo(w, after(timeNo(2), 4 * HOUR));
      expect(w.send).toHaveBeenCalledTimes(1);
    }));

  it('a new template forgets the words set for the old one', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 2);
      await goTo(w, after(timeNo(1), 1000));
      const next = (await list(w, id)).items[1];
      await w.times.setRules(
        w.workspaceId,
        w.ownerId,
        id,
        next.id,
        special('Old'),
      );
      await w.lifecycle.changeRest(w.workspaceId, w.ownerId, id, {
        templateId: await seedTemplate(w),
        rules: RULES,
      });
      expect((await list(w, id)).items[1].isChanged).toBe(false);
    }));

  it('says how many times, when it ends and what it can cost', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 2);
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'repeat',
        repeat: weekly(6),
      });
      const s = await w.audience.summary(w.workspaceId, id);
      expect(s.repeat).toMatchObject({
        times: 6,
        endsOn: addDays(firstDay, 35),
      });
      expect(s.repeat?.next.map((t) => t.at)).toEqual(
        [1, 2, 3, 4].map((n) => timeNo(n).toISOString()),
      );
      expect(s.costUpTo).toBeCloseTo(6 * s.cost!.usd, 3);
      expect(await codeOf(w.campaigns.addMessage(w.workspaceId, id))).toBe(
        'SERIES_OR_REPEAT',
      );
    }));
});
