import { describeInboxDb, seedWorkspace } from '../inbox/testing/inbox-db';
import type { ListChoice } from './campaign-audience.service';
import {
  codeOf,
  seedFile,
  seedNumber,
  seedPerson,
  seedSent,
  seedTemplate,
  WABA,
  withCampaignDb,
  type World,
} from './testing/campaign-db';

const phone = (n: number) => `+9230012345${String(n).padStart(2, '0')}`;
const tag = (t: string, mode: ListChoice['mode'] = 'include'): ListChoice => ({
  mode,
  kind: 'tag',
  tag: t,
});
const picks = (
  contactIds: string[] | undefined,
  mode: ListChoice['mode'] = 'include',
): ListChoice => ({ mode, kind: 'contact', contactIds });
const file = (importId: string): ListChoice => ({
  mode: 'include',
  kind: 'file',
  importId,
});

const draft = async (w: World, name = 'A') =>
  (await w.campaigns.create(w.workspaceId, w.ownerId, { name })).id;
const change = (
  w: World,
  id: string,
  add: ListChoice[],
  remove: ListChoice[] = [],
) => w.audience.changeLists(w.workspaceId, id, { add, remove });
const names = async (
  w: World,
  id: string,
  view: 'getting' | 'left_out' = 'getting',
  q?: string,
) =>
  (
    await w.audience.people(w.workspaceId, id, {
      view,
      q,
      offset: 0,
      limit: 50,
    })
  ).items.map((p) => p.name);

describeInboxDb('CampaignAudienceService (real Postgres)', () => {
  it('counts a person in a tag, a file and by hand once, with every list', () =>
    withCampaignDb(async (w) => {
      const id = await draft(w);
      const amna = await seedPerson(w, {
        name: 'Amna',
        phone: phone(1),
        tags: ['Customers'],
      });
      await seedPerson(w, {
        name: 'Bilal',
        phone: phone(2),
        tags: ['Customers'],
      });
      const importId = await seedFile(w, 'new-year-list.csv', [amna]);

      const all = [tag('customers'), file(importId), picks([amna])];
      expect(await w.audience.count(w.workspaceId, id, all)).toEqual({
        people: 2,
      });
      const s = await change(w, id, all);
      expect(s.audience).toMatchObject({ chosen: 4, repeated: 2, people: 2 });
      expect(s.lists).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'tag',
            label: 'customers',
            people: 2,
          }),
          expect.objectContaining({
            kind: 'file',
            label: 'new-year-list.csv',
            people: 1,
          }),
          expect.objectContaining({ kind: 'contact', label: null, people: 1 }),
        ]),
      );
      const { items } = await w.audience.people(w.workspaceId, id, {
        view: 'getting',
        offset: 0,
        limit: 1,
      });
      expect(items).toHaveLength(1);
      expect([...items[0].from].sort()).toEqual(
        ['customers', 'new-year-list.csv', null].sort(),
      );
    }));

  it('gives each person left out their own reason', () =>
    withCampaignDb(async (w) => {
      const id = await draft(w);
      const earlier = await draft(w, 'Earlier');
      const add = (name: string, p: string | null, over: object = {}) =>
        seedPerson(w, {
          name,
          phone: p,
          email: `${name}@x.co`,
          tags: ['All'],
          ...over,
        });
      await add('Getting', phone(1));
      await add('Canada', '+14165550123');
      await add('Staff', phone(2), { tags: ['All', 'Staff'] });
      await add('NoPhone', null);
      await add('Usa', '+12125550123');
      await add('Stopped', phone(3));
      await add('Recent', phone(4));
      await add('LongAgo', phone(5));
      await add('NoOptIn', phone(6), { hasOptIn: false });
      const gone = await add('Removed', phone(7));
      await w.client.query(
        `INSERT INTO whatsapp_marketing_stops (waba_id, phone_e164, how)
         VALUES ($1, $2, 'meta'), ('waba-other', $3, 'meta')`,
        [WABA, phone(3), phone(1)],
      );
      await seedSent(w, earlier, [
        { phone: phone(4), daysAgo: 1 },
        { phone: phone(5), daysAgo: 3 },
      ]);

      const s = await change(w, id, [
        tag('All'),
        tag('staff', 'exclude'),
        picks([gone], 'exclude'),
      ]);
      expect(s.audience.leftOut).toEqual({
        removed: 1,
        tag: 1,
        no_phone: 1,
        us_number: 1,
        stopped: 1,
        recent: 1,
        no_opt_in: 1,
      });
      expect(await names(w, id)).toEqual(['Canada', 'Getting', 'LongAgo']);

      // A Utility message may go to US numbers.
      const templateId = await seedTemplate(w, { category: 'UTILITY' });
      await w.campaigns.setMessage(w.workspaceId, id, {
        templateId,
        rules: { blanks: [] },
      });
      expect(await names(w, id)).toContain('Usa');

      // Recently messaged people come back when that is switched off.
      await w.campaigns.update(w.workspaceId, id, { skipRecentDays: null });
      expect(await names(w, id)).toContain('Recent');

      const csv = await w.audience.leftOutCsv(w.workspaceId, id);
      expect(csv.body).toContain(
        `NoOptIn,${phone(6)},NoOptIn@x.co,No opt-in on this number`,
      );
    }));

  it('removes one list or person and brings a person back', () =>
    withCampaignDb(async (w) => {
      const id = await draft(w);
      const a = await seedPerson(w, {
        name: 'A',
        phone: phone(1),
        tags: ['VIP'],
      });
      const b = await seedPerson(w, { name: 'B', phone: phone(2) });
      await change(w, id, [tag('VIP'), tag('vip'), picks([a, b])]);

      await change(w, id, [picks([a], 'exclude')]);
      expect(await names(w, id)).toEqual(['B']);
      expect(await names(w, id, 'left_out')).toEqual(['A']);
      await change(w, id, [picks([a])]);
      expect(await names(w, id)).toEqual(['A', 'B']);

      await change(w, id, [], [picks(undefined)]);
      expect(await names(w, id)).toEqual(['A']);
      const s = await change(w, id, [], [tag('VIP')]);
      expect(s.lists).toEqual([]);
      expect(s).toMatchObject({ cost: null, plan: null });
      expect(await codeOf(change(w, id, [picks(undefined)]))).toBe(
        'CHOOSE_CONTACTS',
      );
    }));

  it("refuses another workspace's file and campaign, and never adds its people", () =>
    withCampaignDb(async (w) => {
      const id = await draft(w);
      const other = { ...w, ...(await seedWorkspace(w.client)) };
      const theirs = await seedPerson(other, {
        name: 'Theirs',
        phone: phone(1),
        tags: ['VIP'],
        hasOptIn: false,
      });
      const theirFile = await seedFile(other, 'theirs.csv', [theirs]);

      expect(await codeOf(change(w, id, [file(theirFile)]))).toBe(
        'LIST_NOT_FOUND',
      );
      const itself: ListChoice = {
        mode: 'include',
        kind: 'campaign',
        campaignId: id,
        group: 'everyone',
      };
      expect(await codeOf(change(w, id, [itself]))).toBe('LIST_NOT_FOUND');
      const s = await change(w, id, [picks([theirs]), tag('VIP')]);
      expect(s.audience.chosen).toBe(0);
      expect(await w.audience.files(w.workspaceId)).toEqual([]);
      expect(
        await w.audience.count(w.workspaceId, id, [file(theirFile)]),
      ).toEqual({ people: 0 });
      expect(await codeOf(w.audience.summary(other.workspaceId, id))).toBe(
        'CAMPAIGN_NOT_FOUND',
      );
    }));

  it('adds the people of an earlier campaign by what they did', () =>
    withCampaignDb(async (w) => {
      const id = await draft(w);
      const earlier = await draft(w, 'Autumn gift boxes');
      for (const [n, name] of [
        [1, 'Read'],
        [2, 'Replied'],
        [3, 'Unread'],
        [4, 'Failed'],
      ] as const) {
        await seedPerson(w, { name, phone: phone(n) });
      }
      await seedSent(w, earlier, [
        { phone: phone(1), isRead: true, daysAgo: 9 },
        { phone: phone(2), isRead: true, daysAgo: 9 },
        { phone: phone(3), daysAgo: 9 },
        { phone: phone(4), state: 'waiting' },
        // Reached, but no longer in Contacts.
        { phone: phone(9), daysAgo: 9 },
      ]);
      // The second time, the same person replied without a read receipt.
      await seedSent(w, earlier, [
        { phone: phone(2), isReplied: true, daysAgo: 8 },
      ]);

      const [found] = await w.audience.earlier(w.workspaceId);
      expect(found).toMatchObject({
        campaignId: earlier,
        name: 'Autumn gift boxes',
        groups: { everyone: 3, replied: 1, read_no_reply: 1, no_read: 1 },
      });
      const group = (g: ListChoice['group']): ListChoice => ({
        mode: 'include',
        kind: 'campaign',
        campaignId: earlier,
        group: g,
      });
      for (const [g, name] of [
        ['read_no_reply', 'Read'],
        ['replied', 'Replied'],
        ['no_read', 'Unread'],
      ] as const) {
        await change(w, id, [group(g)]);
        expect(await names(w, id)).toEqual([name]);
        await change(w, id, [], [group(g)]);
      }
      const s = await change(w, id, [group('everyone')]);
      expect(s.audience.people).toBe(3);
    }));

  it('saves opt-ins only for the people and the number that were confirmed', () =>
    withCampaignDb(async (w) => {
      const id = await draft(w);
      const people: string[] = [];
      for (const n of [1, 2]) {
        people.push(
          await seedPerson(w, {
            name: `P${n}`,
            phone: phone(n),
            tags: ['VIP'],
            hasOptIn: false,
          }),
        );
      }
      await seedPerson(w, {
        name: 'Usa',
        phone: '+12125550123',
        tags: ['VIP'],
        hasOptIn: false,
      });
      const shown = await change(w, id, [tag('VIP')]);
      const token = async () =>
        (await w.audience.summary(w.workspaceId, id)).optInToken!;
      const confirm = (t: string) =>
        w.audience.confirmOptIn(w.workspaceId, w.ownerId, id, t);
      const stored = async () =>
        (
          await w.client.query<{ contact_key: string }>(
            `SELECT contact_key FROM whatsapp_contact_consents
              WHERE channel_id = $1 AND consented_by_user_id = $2 ORDER BY 1`,
            [w.channelId, w.ownerId],
          )
        ).rows.map((r) => r.contact_key);

      // Still two people, but one of them has another phone now.
      const move = (to: string) =>
        w.client.query(`UPDATE contacts SET phone_e164 = $2 WHERE id = $1`, [
          people[1],
          to,
        ]);
      await move(phone(3));
      expect(await codeOf(confirm(shown.optInToken!))).toBe('PEOPLE_CHANGED');
      await move(phone(2));

      // The same people on another number: they agreed for the first one.
      const second = await seedNumber(w.client, w.workspaceId);
      await w.campaigns.update(w.workspaceId, id, { channelId: second });
      expect(await codeOf(confirm(shown.optInToken!))).toBe('PEOPLE_CHANGED');
      await w.campaigns.update(w.workspaceId, id, { channelId: w.channelId });
      expect(await stored()).toEqual([]);

      const s = await confirm(await token());
      expect(s.optInToken).toBeNull();
      expect(s.audience).toMatchObject({
        people: 2,
        leftOut: { no_opt_in: 0, us_number: 1 },
      });
      // The person who can't get it anyway was not confirmed.
      expect(await stored()).toEqual([phone(1).slice(1), phone(2).slice(1)]);
    }));

  it('plans the days around other campaigns and what went out today', () =>
    withCampaignDb(async (w) => {
      const id = await draft(w);
      const other = await draft(w, 'Friday special');
      for (let n = 1; n <= 6; n += 1) {
        await seedPerson(w, { phone: phone(n), tags: ['VIP'] });
      }
      await w.client.query(
        `INSERT INTO whatsapp_send_ledger (limit_key, phone_e164, sent_at)
         VALUES ($1, '+923009999991', now()), ($1, '+923009999991', now()),
                ($1, '+923009999992', now() - interval '3 days')`,
        [WABA],
      );
      const now = new Date();
      now.setUTCHours(12, 0, 0, 0);
      const day = (n: number) =>
        new Date(now.getTime() + n * 86_400_000).toISOString().slice(0, 10);
      await seedSent(w, other, [
        { phone: '+923009999993', state: 'waiting', plannedOn: day(1) },
      ]);
      await w.client.query(
        `UPDATE campaigns SET status = 'active' WHERE id = $1`,
        [other],
      );
      await change(w, id, [tag('VIP')]);
      await w.campaigns.update(w.workspaceId, id, { sendMode: 'now' });

      w.meta = { perDay: 3, isUnlimited: false };
      const s = await w.audience.summary(w.workspaceId, id, now);
      expect(s).toMatchObject({
        quality: 'high',
        limit: { isKnown: true, perDay: 3 },
      });
      expect(s.plan?.days.map((d) => [d.date, d.people, d.others])).toEqual([
        [day(0), 2, 0],
        [day(1), 2, 1],
        [day(2), 2, 0],
      ]);
      expect(s.cost?.usd).toBeCloseTo(6 * 0.0473, 4);

      w.meta = { perDay: null, isUnlimited: true };
      const open = await w.audience.summary(w.workspaceId, id, now);
      expect(open.plan?.days).toHaveLength(1);

      w.meta = null;
      const unknown = await w.audience.summary(w.workspaceId, id, now);
      expect(unknown).toMatchObject({
        quality: 'unknown',
        limit: { isKnown: false, perDay: null },
        plan: null,
        audience: { people: 6 },
        startsAt: now.toISOString(),
        isMovedByQuietHours: false,
      });

      // The start is known even when Meta doesn't tell the limit.
      const night = new Date(now);
      night.setUTCHours(23);
      await w.campaigns.update(w.workspaceId, id, {
        quietHours: { enabled: true, from: '21:00', to: '09:00' },
      });
      const moved = await w.audience.summary(w.workspaceId, id, night);
      expect(moved).toMatchObject({ plan: null, isMovedByQuietHours: true });
      expect(new Date(moved.startsAt).getTime()).toBeGreaterThan(
        night.getTime(),
      );
    }));

  it('finds people by name, email or a phone typed the local way', () =>
    withCampaignDb(async (w) => {
      const id = await draft(w);
      await seedPerson(w, {
        name: 'Amna Raza',
        phone: '+923215550142',
        tags: ['VIP'],
      });
      await seedPerson(w, {
        name: 'Bilal',
        email: 'bk@x.co',
        phone: '+923332109045',
        tags: ['VIP'],
      });
      await change(w, id, [tag('VIP')]);
      expect(await names(w, id, 'getting', 'raza')).toEqual(['Amna Raza']);
      expect(await names(w, id, 'getting', 'BK@x')).toEqual(['Bilal']);
      expect(await names(w, id, 'getting', '0321 555')).toEqual(['Amna Raza']);
      expect(await names(w, id, 'getting', 'nobody')).toEqual([]);
    }));
});
