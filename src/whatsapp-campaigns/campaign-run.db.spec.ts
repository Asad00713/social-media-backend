import { describeInboxDb, seedMember } from '../inbox/testing/inbox-db';
import { RecipientsService } from '../notifications/recipients.service';
import type { TemplateTestSendService } from '../whatsapp-templates/services/template-test-send.service';
import { loadCampaignBriefs } from './campaign-brief';
import { CampaignReadyService } from './campaign-ready.service';
import { codeOf, seedTemplate } from './testing/campaign-db';
import {
  metaError,
  phoneOf,
  RULES,
  seedReady,
  withRunWorld,
  type RunWorld,
} from './testing/run-world';

const launch = (w: RunWorld, id: string, people: number, now?: Date) =>
  w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people }, now);

const states = async (w: RunWorld, id: string) =>
  (await w.people(id)).map((p) => p.state);

describeInboxDb('Launching and running a campaign (real Postgres)', () => {
  it('launches once, sends to everyone once, and puts each message in the Inbox', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 12);
      expect(await codeOf(launch(w, id, 11))).toBe('PEOPLE_CHANGED');
      expect(await w.statusOf(id)).toBe('draft');

      await launch(w, id, 12);
      expect(await codeOf(launch(w, id, 12))).toBe('CAMPAIGN_NOT_DRAFT');
      expect(await w.statusOf(id)).toBe('active');
      expect(new Set(await states(w, id))).toEqual(new Set(['waiting']));

      await w.drain();
      await w.drain();
      expect(w.send).toHaveBeenCalledTimes(12);
      const people = await w.people(id);
      expect(new Set(w.send.mock.calls.map((c) => c[2].to)).size).toBe(12);
      expect(people.every((p) => p.state === 'sent' && p.thread_key)).toBe(
        true,
      );
      const first = w.send.mock.calls[0][2];
      expect(first).toMatchObject({
        isMarketing: true,
        components: [
          { type: 'body', parameters: [{ type: 'text', text: 'P0' }] },
        ],
      });
      expect(people.some((p) => p.id === first.tag)).toBe(true);

      const chats = await w.client.query<{ n: number; unread: number }>(
        `SELECT count(*)::int AS n, sum(unread_count)::int AS unread
           FROM inbox_conversations WHERE workspace_id = $1`,
        [w.workspaceId],
      );
      expect(chats.rows[0]).toEqual({ n: 12, unread: 0 });

      // Done, but Meta gets two minutes to say something went wrong.
      await w.tick.sweep(new Date());
      expect(await w.statusOf(id)).toBe('active');
      await w.tick.sweep(new Date(Date.now() + 3 * 60_000));
      expect(await w.statusOf(id)).toBe('completed');
      expect(w.news.map((n) => n.news)).toEqual([
        { kind: 'finished', people: 12 },
      ]);
    }));

  it('says what is missing, waits for Meta to read the message, and keeps a schedule', () =>
    withRunWorld(async (w) => {
      const { id: empty } = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'Empty',
      });
      expect(await codeOf(launch(w, empty, 1))).toBe('NOT_READY');

      const id = await seedReady(w, 2, { status: 'PENDING' });
      const startAt = new Date(Date.now() + 3_600_000);
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'later',
        startAt: startAt.toISOString(),
      });
      await launch(w, id, 2);
      expect(await w.statusOf(id)).toBe('scheduled');
      expect(await w.people(id)).toEqual([]);

      // Until the first message an Owner edits it; a Member can't.
      const rename = (canBroadcast: boolean) =>
        w.campaigns.update(
          w.workspaceId,
          id,
          { name: 'New' },
          { canBroadcast },
        );
      expect(await codeOf(rename(false))).toBe('CAMPAIGN_NOT_DRAFT');
      expect((await rename(true)).name).toBe('New');
      expect(
        await codeOf(
          w.campaigns.update(
            w.workspaceId,
            id,
            { startAt: new Date(0).toISOString() },
            { canBroadcast: true },
          ),
        ),
      ).toBe('START_PASSED');

      const later = new Date(startAt.getTime() + 60_000);
      await w.tick.sweep(new Date());
      expect(await w.people(id)).toEqual([]);
      await w.tick.sweep(later);
      expect(await w.people(id)).toEqual([]); // Meta is still reading it.
      await w.client.query(
        `UPDATE whatsapp_message_templates SET status = 'APPROVED'`,
      );
      await w.tick.sweep(later);
      expect(await states(w, id)).toEqual(['waiting', 'waiting']);
      expect(await codeOf(rename(true))).toBe('CAMPAIGN_NOT_DRAFT');
      expect(
        await codeOf(w.lifecycle.cancel(w.workspaceId, w.ownerId, id)),
      ).toBe('NOT_SCHEDULED');
    }));

  it('quiet hours move the start, and "Start now anyway" doesn’t wait', () =>
    withRunWorld(async (w) => {
      const night = new Date(Date.now() + 86_400_000);
      night.setUTCHours(23, 0, 0, 0);
      const quietHours = { enabled: true, from: '21:00', to: '09:00' };
      const a = await seedReady(w, 1);
      const b = await seedReady(w, 1, { from: 50 });
      for (const id of [a, b]) {
        await w.campaigns.update(w.workspaceId, id, { quietHours });
      }
      await launch(w, a, 1, night);
      expect(await w.statusOf(a)).toBe('scheduled');
      const start = (await w.campaigns.get(w.workspaceId, a)).startAt;
      expect(new Date(start!).getUTCHours()).toBe(10);

      await w.lifecycle.launch(
        w.workspaceId,
        w.ownerId,
        b,
        { people: 1, startNow: true },
        night,
      );
      w.sender.now = () => night;
      await w.drain();
      expect(await states(w, b)).toEqual(['sent']);

      await w.lifecycle.cancel(w.workspaceId, w.ownerId, a);
      expect(await w.campaigns.get(w.workspaceId, a)).toMatchObject({
        status: 'draft',
        startAt: null,
        plannedPeople: 0,
      });
    }));

  it('pauses, continues, changes the rest and stops', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 14);
      const act = (what: 'pause' | 'stop') =>
        w.lifecycle[what](w.workspaceId, w.ownerId, id);
      const resume = () => w.lifecycle.resume(w.workspaceId, w.ownerId, id, {});
      await launch(w, id, 14);
      // One batch, then the user pauses.
      let batches = 0;
      await w.sender.run(w.channelId, () => (batches += 1) > 1);
      expect(w.send).toHaveBeenCalledTimes(10);
      await act('pause');
      expect(await codeOf(act('pause'))).toBe('NOT_RUNNING');
      await w.drain();
      expect(w.send).toHaveBeenCalledTimes(10);

      const templateId = await seedTemplate(w, { body: 'New: {{1}}' });
      const rest = (rules = RULES) =>
        w.lifecycle.changeRest(w.workspaceId, w.ownerId, id, {
          templateId,
          rules,
        });
      expect(await codeOf(rest({ blanks: [] }))).toBe('NOT_READY');
      await rest();
      await resume();
      expect(await codeOf(resume())).toBe('NOT_PAUSED');
      batches = 0;
      w.send.mockRejectedValue(metaError(131026));
      await w.client.query(
        `UPDATE whatsapp_campaign_recipients SET next_try_at = now() + interval '1 hour'
          WHERE campaign_id = $1 AND state = 'waiting' AND send_order > 12`,
        [id],
      );
      await w.drain();
      await act('stop');
      expect(await w.statusOf(id)).toBe('completed');
      const people = await w.people(id);
      expect(people.slice(10).map((p) => [p.state, p.reason])).toEqual([
        ['failed', 'not_on_whatsapp'],
        ['failed', 'not_on_whatsapp'],
        ['skipped', 'campaign_stopped'],
        ['skipped', 'campaign_stopped'],
      ]);
      expect(
        (await w.report.report(w.workspaceId, id)).events.map((e) => e.type),
      ).toEqual([
        'launched',
        'started',
        'paused',
        'changed',
        'resumed',
        'stopped',
      ]);
      const [brief] = (await loadCampaignBriefs(w.db, [id])).values();
      expect(brief).toMatchObject({
        isStopped: true,
        progress: { total: 14, reached: 10, failed: 2, waiting: 0 },
      });
    }));

  it('a Member asks, an Admin sends it back, then approves', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      const member = await seedMember(w.client, w.workspaceId, 'MEMBER');
      const admin = await seedMember(w.client, w.workspaceId, 'ADMIN');
      const ask = (approverId?: string) =>
        w.approval.ask(w.workspaceId, member, id, { note: 'Eid', approverId });
      expect(await codeOf(ask(member))).toBe('APPROVER_NOT_FOUND');
      await ask(admin);
      expect(await codeOf(ask(admin))).toBe('AWAITING_APPROVAL');
      expect(await codeOf(w.approval.remind(w.workspaceId, id))).toBe(
        'REMINDED_RECENTLY',
      );
      expect(
        await codeOf(w.campaigns.update(w.workspaceId, id, { name: 'X' })),
      ).toBe('AWAITING_APPROVAL');

      await w.approval.sendBack(w.workspaceId, admin, id, 'Fix the date');
      expect((await w.campaigns.get(w.workspaceId, id)).approval).toMatchObject(
        {
          state: 'sent_back',
          askedBy: { id: member },
          decidedBy: { id: admin },
          decisionNote: 'Fix the date',
        },
      );
      await ask();
      await w.approval.takeBack(w.workspaceId, member, id);
      expect(await codeOf(w.approval.takeBack(w.workspaceId, member, id))).toBe(
        'NOT_AWAITING_APPROVAL',
      );
      await ask();
      await w.lifecycle.launch(w.workspaceId, admin, id, { people: 1 });
      expect((await w.campaigns.get(w.workspaceId, id)).approval?.state).toBe(
        'approved',
      );
      expect(w.news.map((n) => n.news.kind)).toEqual([
        'asked',
        'sent_back',
        'asked',
        'asked',
        'approved',
      ]);
    }));

  it('a yes given before the question was taken back sends nothing', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      await w.approval.ask(w.workspaceId, w.ownerId, id, {});
      const { updatedAt } = await w.campaigns.get(w.workspaceId, id);
      await w.approval.takeBack(w.workspaceId, w.ownerId, id);
      expect(
        await codeOf(
          w.lifecycle.launch(w.workspaceId, w.ownerId, id, {
            people: 1,
            updatedAt,
          }),
        ),
      ).toBe('CAMPAIGN_CHANGED');
      expect(await w.statusOf(id)).toBe('draft');
    }));

  it('"Send now" still leaves out whoever would get the offer too late', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'later',
        startAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await w.lifecycle.launch(w.workspaceId, w.ownerId, id, {
        people: 1,
        leaveOutLate: true,
      });
      await w.lifecycle.sendNow(w.workspaceId, w.ownerId, id, { people: 1 });
      expect(await w.campaigns.get(w.workspaceId, id)).toMatchObject({
        status: 'active',
        isLeavingOutLate: true,
        isFirst: false,
      });
    }));

  it('a scheduled campaign is not late while Meta still reads its message', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1, { status: 'PENDING' });
      const startAt = new Date(Date.now() + 3_600_000);
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'later',
        startAt: startAt.toISOString(),
      });
      const ready = new CampaignReadyService(
        w.db,
        w.audience,
        w.accounts,
        new RecipientsService(w.db),
        {} as TemplateTestSendService,
      );
      const later = new Date(startAt.getTime() + 60_000);
      const problems = async () =>
        (await ready.ready(w.workspaceId, id, later)).problems;
      expect(await problems()).toEqual(['time_passed']);
      await launch(w, id, 1);
      expect(await problems()).toEqual([]);
    }));

  it('the list says "no message" until one is chosen', () =>
    withRunWorld(async (w) => {
      const { id } = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'Empty',
      });
      const count = async () =>
        (await loadCampaignBriefs(w.db, [id])).get(id)?.messageCount;
      expect(await count()).toBe(0);
      await w.campaigns.setMessage(w.workspaceId, id, {
        templateId: await seedTemplate(w),
        rules: RULES,
      });
      expect(await count()).toBe(1);
    }));

  it('a late yes sends nothing once the start has passed', () =>
    withRunWorld(async (w) => {
      const id = await seedReady(w, 1);
      const startAt = new Date(Date.now() + 60_000);
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'later',
        startAt: startAt.toISOString(),
      });
      await w.approval.ask(w.workspaceId, w.ownerId, id, {});
      const late = new Date(startAt.getTime() + 1000);
      expect(await codeOf(launch(w, id, 1, late))).toBe('START_PASSED');
      expect(await w.statusOf(id)).toBe('draft');
      expect(phoneOf(0)).toMatch(/^\+923/);
    }));
});
