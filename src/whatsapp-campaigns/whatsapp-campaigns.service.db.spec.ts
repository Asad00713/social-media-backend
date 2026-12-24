import { describeInboxDb, seedWorkspace } from '../inbox/testing/inbox-db';
import {
  codeOf,
  seedNumber,
  seedPerson,
  seedTemplate,
  withCampaignDb,
} from './testing/campaign-db';
import type { MessageRules } from './types/message-rules';

const rules: MessageRules = {
  blanks: [
    {
      component: 'BODY',
      key: '1',
      rule: { from: 'contact', field: 'first_name', fallback: 'there' },
    },
  ],
};

describeInboxDb('WhatsAppCampaignsService (real Postgres)', () => {
  it('creates a draft on the only number, and shows it in the campaign list', () =>
    withCampaignDb(async (w) => {
      const c = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'New Year offer',
      });
      expect(c).toMatchObject({
        name: 'New Year offer',
        status: 'draft',
        number: {
          channelId: w.channelId,
          name: 'Asad',
          phone: '+92 300 0001100',
        },
        sendMode: null,
        startAt: null,
        quietHours: { enabled: true, from: '21:00', to: '09:00' },
        skipRecentDays: 2,
        messages: [{ position: 1, template: null, issues: [] }],
      });
      const row = await w.client.query(
        `SELECT type, channel_ids, platforms, schedule->>'type' AS schedule FROM campaigns WHERE id = $1`,
        [c.id],
      );
      expect(row.rows[0]).toEqual({
        type: 'whatsapp',
        channel_ids: [String(w.channelId)],
        platforms: ['whatsapp'],
        schedule: 'whatsapp',
      });
    }));

  it('asks which number when there are two, and refuses one of another workspace', () =>
    withCampaignDb(async (w) => {
      const second = await seedNumber(w.client, w.workspaceId);
      const other = await seedWorkspace(w.client);
      const foreign = await seedNumber(w.client, other.workspaceId);
      const create = (channelId?: number) =>
        w.campaigns.create(w.workspaceId, w.ownerId, { name: 'A', channelId });

      expect(await codeOf(create())).toBe('CHOOSE_NUMBER');
      expect(await codeOf(create(foreign))).toBe('NUMBER_NOT_FOUND');
      expect((await create(second)).number?.channelId).toBe(second);

      const empty = await seedWorkspace(w.client);
      expect(
        await codeOf(
          w.campaigns.create(empty.workspaceId, empty.ownerId, { name: 'A' }),
        ),
      ).toBe('NO_NUMBER');
    }));

  it('saves the message, and says which blanks are still empty', () =>
    withCampaignDb(async (w) => {
      const { id } = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'A',
      });
      const templateId = await seedTemplate(w);
      const set = (r: MessageRules) =>
        w.campaigns.setMessage(w.workspaceId, id, { templateId, rules: r });

      const half = await set({ blanks: [] });
      expect(half.messages[0].issues).toHaveLength(1);
      const full = await set(rules);
      expect(full.messages[0]).toMatchObject({
        template: { id: templateId, category: 'MARKETING' },
        rules,
        issues: [],
      });

      const cleared = await w.campaigns.setMessage(w.workspaceId, id, {
        templateId: null,
        rules,
      });
      expect(cleared.messages[0]).toMatchObject({
        template: null,
        rules: { blanks: [] },
      });
    }));

  it('takes a template in review, never a paused one or one of someone else', () =>
    withCampaignDb(async (w) => {
      const { id } = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'A',
      });
      const set = (templateId: string) =>
        w.campaigns.setMessage(w.workspaceId, id, { templateId, rules });

      const inReview = await seedTemplate(w, { status: 'PENDING' });
      expect(await codeOf(set(inReview))).toBe('no error');
      const paused = await seedTemplate(w, { status: 'PAUSED' });
      expect(await codeOf(set(paused))).toBe('TEMPLATE_NOT_USABLE');
      const code = await seedTemplate(w, { category: 'AUTHENTICATION' });
      expect(await codeOf(set(code))).toBe('TEMPLATE_NOT_USABLE');
      const otherAccount = await seedTemplate(w, { wabaId: 'waba-2' });
      expect(await codeOf(set(otherAccount))).toBe('TEMPLATE_NOT_FOUND');
      const other = await seedWorkspace(w.client);
      const foreign = await seedTemplate({ ...w, ...other });
      expect(await codeOf(set(foreign))).toBe('TEMPLATE_NOT_FOUND');

      // Paused after it was chosen: its blanks can still be edited.
      await w.client.query(
        `UPDATE whatsapp_message_templates SET status = 'PAUSED' WHERE id = $1`,
        [inReview],
      );
      expect(await codeOf(set(inReview))).toBe('no error');
    }));

  it("doesn't lose the message silently when the number changes account", () =>
    withCampaignDb(async (w) => {
      const sibling = await seedNumber(w.client, w.workspaceId);
      const other = await seedNumber(w.client, w.workspaceId, 'waba-2');
      const { id } = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'A',
        channelId: w.channelId,
      });
      const templateId = await seedTemplate(w);
      await w.campaigns.setMessage(w.workspaceId, id, { templateId, rules });
      const move = (channelId: number, clearMessage?: boolean) =>
        w.campaigns.update(w.workspaceId, id, { channelId, clearMessage });

      expect((await move(sibling)).messages[0].template?.id).toBe(templateId);
      expect(await codeOf(move(other))).toBe('OTHER_ACCOUNT');
      expect((await w.campaigns.get(w.workspaceId, id)).number?.channelId).toBe(
        sibling,
      );
      const moved = await move(other, true);
      expect(moved).toMatchObject({
        wabaId: 'waba-2',
        number: { channelId: other },
        messages: [{ template: null, rules: { blanks: [] } }],
      });
    }));

  it('changes only what is sent; "now" clears the time', () =>
    withCampaignDb(async (w) => {
      const { id } = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'A',
      });
      const startAt = '2027-01-04T05:00:00.000Z';
      const patch = (p: Parameters<typeof w.campaigns.update>[2]) =>
        w.campaigns.update(w.workspaceId, id, p);
      await patch({ sendMode: 'later', startAt, skipRecentDays: null });
      expect(await patch({ name: 'B' })).toMatchObject({
        name: 'B',
        sendMode: 'later',
        startAt,
        skipRecentDays: null,
      });
      expect(await patch({ sendMode: 'now' })).toMatchObject({
        sendMode: 'now',
        startAt: null,
      });
    }));

  it('duplicates the message and lists, not the time', () =>
    withCampaignDb(async (w) => {
      const { id } = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'A',
      });
      const templateId = await seedTemplate(w);
      await w.campaigns.setMessage(w.workspaceId, id, { templateId, rules });
      await w.campaigns.update(w.workspaceId, id, {
        sendMode: 'later',
        startAt: '2027-01-04T05:00:00Z',
      });
      await seedPerson(w, { phone: '+923001234567', tags: ['VIP'] });
      await w.audience.changeLists(w.workspaceId, id, {
        add: [{ mode: 'include', kind: 'tag', tag: 'vip' }],
        remove: [],
      });

      const copy = await w.campaigns.duplicate(w.workspaceId, w.ownerId, id);
      expect(copy.id).not.toBe(id);
      expect(copy).toMatchObject({
        name: 'A (copy)',
        status: 'draft',
        sendMode: null,
        startAt: null,
        messages: [{ template: { id: templateId }, rules }],
      });
      const summary = await w.audience.summary(w.workspaceId, copy.id);
      expect(summary.audience.people).toBe(1);
    }));

  it('changes and deletes only a draft of this workspace', () =>
    withCampaignDb(async (w) => {
      const { id } = await w.campaigns.create(w.workspaceId, w.ownerId, {
        name: 'A',
      });
      const other = await seedWorkspace(w.client);
      expect(await codeOf(w.campaigns.get(other.workspaceId, id))).toBe(
        'CAMPAIGN_NOT_FOUND',
      );
      expect(await codeOf(w.campaigns.remove(other.workspaceId, id))).toBe(
        'CAMPAIGN_NOT_FOUND',
      );
      const status = (s: string) =>
        w.client.query(`UPDATE campaigns SET status = $2 WHERE id = $1`, [
          id,
          s,
        ]);
      await status('active');
      expect(
        await codeOf(w.campaigns.update(w.workspaceId, id, { name: 'B' })),
      ).toBe('CAMPAIGN_NOT_DRAFT');
      expect(await codeOf(w.campaigns.remove(w.workspaceId, id))).toBe(
        'CAMPAIGN_NOT_DRAFT',
      );
      await status('draft');
      await w.campaigns.remove(w.workspaceId, id);
      const left = await w.client.query(
        `SELECT 1 FROM whatsapp_campaign_messages WHERE campaign_id = $1`,
        [id],
      );
      expect(left.rows).toEqual([]);
    }));
});
