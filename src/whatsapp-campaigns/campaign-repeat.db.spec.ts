import type { Repeat } from '../drizzle/schema/whatsapp-campaigns.schema';
import { describeInboxDb } from '../inbox/testing/inbox-db';
import { addDays } from '../planner/lib/workspace-time';
import { loadLimitUse } from './audience.queries';
import { loadCampaignBriefs } from './campaign-brief';
import { codeOf, seedPerson, seedTemplate, WABA } from './testing/campaign-db';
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

  it('back in line from the last time, one person still gets one message', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 2, 2);
      await goTo(w, after(timeNo(1), 1000));
      const at = after(timeNo(2), 1000);
      w.sender.now = () => at;
      await w.tick.sweep(at);
      // Meta's "failed" about last time comes only now.
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET state = 'waiting'
          WHERE campaign_id = $1 AND phone_e164 = $2 AND state = 'sent'`,
        [id, phoneOf(0)],
      );
      await w.drain();
      const to = w.send.mock.calls.slice(2).map((c) => c[2].to);
      expect(to.sort()).toEqual(
        [phoneOf(0), phoneOf(1)].map((p) => p.slice(1)),
      );
      const mine = (await w.people(id)).filter((p) => p.phone === phoneOf(0));
      expect(mine.map((p) => p.reason ?? p.state).sort()).toEqual([
        'next_time',
        'sent',
      ]);
    }));

  it('a time that starts while the last words are in hand gets its own', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 2);
      await w.tick.sweep(after(timeNo(1), 1000));
      const next = (await list(w, id)).items[1];
      await w.times.setRules(
        w.workspaceId,
        w.ownerId,
        id,
        next.id,
        special('FISH'),
      );
      const at = after(timeNo(2), 1000);
      w.sender.now = () => at;
      jest.spyOn(w.accounts, 'refresh').mockImplementationOnce(async () => {
        expect(await w.runs.start(id, at)).toBe('started');
      });
      await w.drain();
      expect(words(w)).toEqual(['FISH']);
    }));

  it('ended, it never goes again, also after trying someone again', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 3);
      const third = async () => {
        const { items } = await list(w, id);
        return items[items.length - 1];
      };
      await goTo(w, after(timeNo(1), 1000));
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients
            SET state = 'failed', reason = 'temporary', failed_at = now()
          WHERE campaign_id = $1`,
        [id],
      );
      // Left out by hand: it could be brought back until it has passed.
      const skipped = await third();
      await w.times.skip(w.workspaceId, w.ownerId, id, skipped.id);
      await w.lifecycle.stop(w.workspaceId, w.ownerId, id);
      const now = after(timeNo(1), DAY);
      await w.lifecycle.retry(w.workspaceId, w.ownerId, id, now);
      expect(
        await codeOf(
          w.times.restore(w.workspaceId, w.ownerId, id, skipped.id, now),
        ),
      ).toBe('NOT_RUNNING');
      expect((await list(w, id)).later).toEqual([]);
      await w.lifecycle.pause(w.workspaceId, w.ownerId, id);
      await w.lifecycle.resume(w.workspaceId, w.ownerId, id, {}, now);
      expect(await statesOf(w, id)).toEqual(['sending', 'skipped']);
      await goTo(w, now);
      await goTo(w, after(now, 5 * 60_000));
      expect(await w.statusOf(id)).toBe('completed');
      await goTo(w, after(timeNo(3), 1000));
      expect(w.send).toHaveBeenCalledTimes(2);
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

  describe('changed after it was launched, before its first time', () => {
    const by = { canBroadcast: true };
    /** The first time is left out, and the second has its own words. */
    async function seedChosen(w: RunWorld): Promise<string> {
      const id = await seedRepeat(w, 1, 4);
      const [first] = (await list(w, id)).items;
      await w.times.skip(w.workspaceId, w.ownerId, id, first.id);
      const second = (await list(w, id)).items[1];
      await w.times.setRules(
        w.workspaceId,
        w.ownerId,
        id,
        second.id,
        special('Second'),
      );
      return id;
    }
    const chosen = async (w: RunWorld, id: string) =>
      (await list(w, id)).items.map((t) => [t.plannedAt, t.state, t.isChanged]);

    it('quiet hours leave the skipped time out and the words where they were', () =>
      withRunWorld(async (w) => {
        const id = await seedChosen(w);
        await w.campaigns.update(
          w.workspaceId,
          id,
          { quietHours: { enabled: true, from: '11:00', to: '13:00' } },
          by,
        );
        expect(await chosen(w, id)).toEqual([
          [after(timeNo(1), HOUR).toISOString(), 'skipped', false],
          [after(timeNo(2), HOUR).toISOString(), 'next', true],
        ]);
        await goTo(w, after(timeNo(1), 2 * HOUR));
        expect(w.send).not.toHaveBeenCalled();
        await goTo(w, after(timeNo(2), 2 * HOUR));
        expect(words(w)).toEqual(['Second']);
      }));

    it('so do another hour and another end', () =>
      withRunWorld(async (w) => {
        const id = await seedChosen(w);
        const repeat = { ...weekly(6), time: '15:00' };
        const edited = await w.campaigns.update(
          w.workspaceId,
          id,
          { repeat },
          by,
        );
        const second = after(timeNo(2), 3 * HOUR).toISOString();
        expect(edited).toMatchObject({ startAt: second, nextAt: second });
        expect((await list(w, id)).total).toBe(6);
        expect(await chosen(w, id)).toEqual([
          [after(timeNo(1), 3 * HOUR).toISOString(), 'skipped', false],
          [second, 'next', true],
        ]);
      }));

    it('another rhythm keeps them on the days it still has', () =>
      withRunWorld(async (w) => {
        const id = await seedChosen(w);
        await w.campaigns.update(
          w.workspaceId,
          id,
          { repeat: { ...weekly(4), every: 'two_weeks' } as Repeat },
          by,
        );
        // The second week is gone; its words were for the next one to go.
        expect(await chosen(w, id)).toEqual([
          [timeNo(1).toISOString(), 'skipped', false],
          [timeNo(3).toISOString(), 'next', true],
        ]);
      }));

    it('a start of its own does nothing to a repeat', () =>
      withRunWorld(async (w) => {
        const id = await seedRepeat(w, 1, 2);
        for (const startAt of [timeNo(4).toISOString(), null]) {
          const edited = await w.campaigns.update(
            w.workspaceId,
            id,
            { startAt },
            by,
          );
          expect(edited.startAt).toBe(timeNo(1).toISOString());
        }
      }));
  });

  it('paused over a time: only the ones still ahead are counted', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 5);
      await goTo(w, after(timeNo(1), 1000));
      await w.lifecycle.pause(w.workspaceId, w.ownerId, id);
      const now = after(timeNo(3), DAY);
      const s = await w.audience.summary(w.workspaceId, id, now);
      expect(s.repeat).toMatchObject({ times: 2 });
      expect(s.repeat?.next[0].at).toBe(timeNo(4).toISOString());
      expect(s.startsAt).toBe(timeNo(4).toISOString());
      expect(s.costUpTo).toBeCloseTo(2 * s.cost!.usd, 3);
      await w.lifecycle.stop(w.workspaceId, w.ownerId, id);
      const ended = await w.audience.summary(w.workspaceId, id, now);
      expect(ended.repeat).toMatchObject({ times: 0, next: [] });
    }));

  it('says how many times come after the offer in it has ended', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      const { messages } = await w.campaigns.get(w.workspaceId, id);
      await w.campaigns.setMessage(w.workspaceId, id, {
        templateId: messages[0].template!.id,
        rules: {
          blanks: [
            {
              component: 'BODY',
              key: '1',
              rule: { from: 'date', date: addDays(firstDay, 8) },
            },
          ],
        },
      });
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'repeat',
        repeat: weekly(4),
      });
      const summary = () => w.audience.summary(w.workspaceId, id);
      expect((await summary()).repeat?.afterOffer).toBe(2);
      await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people: 1 });
      await goTo(w, after(timeNo(1), 1000));
      await goTo(w, after(timeNo(2), 1000));
      await goTo(w, after(timeNo(3), -20 * HOUR));
      expect(w.news.at(-1)?.news).toMatchObject({
        kind: 'next_time',
        hasOfferEnded: true,
      });
      const third = (await list(w, id)).items[2];
      await w.times.setRules(
        w.workspaceId,
        w.ownerId,
        id,
        third.id,
        special('No date'),
      );
      expect((await summary()).repeat?.afterOffer).toBe(0);
    }));

  it('a change in the middle of a time is what that time says', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 2, 2);
      w.sender.now = () => after(timeNo(1), 1000);
      await w.tick.sweep(after(timeNo(1), 1000));
      const { messages } = await w.campaigns.get(w.workspaceId, id);
      await w.lifecycle.changeRest(w.workspaceId, w.ownerId, id, {
        templateId: messages[0].template!.id,
        rules: special('New'),
      });
      await w.drain();
      expect(words(w)).toEqual(['New', 'New']);
      expect((await list(w, id)).items[0].rules).toEqual(special('New'));
    }));

  it('shares the daily limit on the days it really goes, and one repeat goes first', () =>
    withRunWorld(async (w) => {
      await w.client.query(
        `UPDATE whatsapp_accounts SET per_day = 250, is_unlimited = false`,
      );
      const evening = (id: string) =>
        w.campaigns.update(
          w.workspaceId,
          id,
          {
            repeat: { ...weekly(2), time: '22:30' },
            quietHours: { enabled: true, from: '21:00', to: '08:00' },
          },
          { canBroadcast: true },
        );
      const older = await seedRepeat(w, 2, 2);
      await evening(older);
      const use = (id: string, turn: 0 | 1) =>
        loadLimitUse(w.db, {
          workspaceId: w.workspaceId,
          wabaId: WABA,
          campaignId: id,
          startAt: new Date(),
          perDay: 250,
          timeZone: 'UTC',
          turn,
        });
      const single = await seedReady(w, 1, { from: 20 });
      const { others, sharing } = await use(single, 1);
      expect(others).toEqual({
        [addDays(firstDay, 1)]: 2,
        [addDays(firstDay, 8)]: 2,
      });
      expect(sharing).toMatchObject([{ campaignId: older, isRepeat: true }]);
      // This one is over long before the repeat goes.
      const s = await w.audience.summary(w.workspaceId, single);
      expect(s.sharesLimitWith).toEqual([]);

      const younger = await seedReady(w, 3, { from: 30 });
      await w.campaigns.update(w.workspaceId, younger, {
        sendMode: 'repeat',
        repeat: weekly(2),
      });
      expect((await use(younger, 0)).others).toEqual(others);
      await w.lifecycle.launch(w.workspaceId, w.ownerId, younger, {
        people: 3,
      });
      const uses = [await use(younger, 0), await use(older, 0)];
      expect(uses.filter((u) => Object.keys(u.others).length > 0)).toHaveLength(
        1,
      );
    }));

  it('the check before "Continue" and "Continue" agree', () =>
    withRunWorld(async (w) => {
      const id = await seedRepeat(w, 1, 2);
      await goTo(w, after(timeNo(1), 1000));
      await w.lifecycle.pause(w.workspaceId, w.ownerId, id);
      const now = after(timeNo(1), DAY);
      const ready = () => w.ready.ready(w.workspaceId, id, now);
      expect((await ready()).problems).toEqual([]);
      const next = (await list(w, id)).items[1];
      await w.client.query(
        `UPDATE whatsapp_campaign_runs SET rules = '{"blanks":[]}' WHERE id = $1`,
        [next.id],
      );
      expect((await ready()).problems).toEqual(['blanks']);
      expect(
        await codeOf(w.lifecycle.resume(w.workspaceId, w.ownerId, id, {}, now)),
      ).toBe('NOT_READY');
    }));
});
