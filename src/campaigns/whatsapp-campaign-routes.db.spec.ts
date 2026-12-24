import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { describeInboxDb } from '../inbox/testing/inbox-db';
import {
  seedPerson,
  withCampaignDb,
} from '../whatsapp-campaigns/testing/campaign-db';
import type { CampaignPublishingService } from './campaign-publishing.service';
import { CampaignsService } from './campaigns.service';
import { assertCampaignInWorkspace } from '../posts/composer/lib/draft-organise';
import { EvergreenScoringService } from './evergreen-scoring.service';
import { EvergreenService } from './evergreen.service';

// The service reads the global db: point it at the rolled-back transaction.
const mockHolder: { db: unknown } = { db: null };
jest.mock('../drizzle/db', () => ({
  get db() {
    return mockHolder.db;
  },
}));

describeInboxDb('a WhatsApp campaign on the posts campaign routes', () => {
  it('is listed, and every write refuses it without touching it', () =>
    withCampaignDb(async (w) => {
      mockHolder.db = w.db;
      const svc = new CampaignsService(
        {} as CampaignPublishingService,
        {} as EvergreenService,
      );
      const ws = w.workspaceId;
      const { id } = await w.campaigns.create(ws, w.ownerId, { name: 'Offer' });

      const [listed] = await svc.list(ws);
      expect(listed).toMatchObject({
        id,
        type: 'whatsapp',
        nextRunAt: null,
        whatsapp: {
          messageCount: 1,
          hasPeople: false,
          sendMode: null,
          startAt: null,
        },
      });
      await seedPerson(w, { phone: '+923001234567', tags: ['VIP'] });
      await w.audience.changeLists(ws, id, {
        add: [{ mode: 'include', kind: 'tag', tag: 'VIP' }],
        remove: [],
      });
      expect((await svc.getOne(ws, id)).whatsapp?.hasPeople).toBe(true);
      expect(
        await svc.listSpans(ws, new Date(0), new Date('2099-01-01')),
      ).toEqual([]);

      const day = '2099-10-05';
      const event = { date: day, channelId: String(w.channelId) };
      const row = () =>
        w.client.query(`SELECT * FROM campaigns WHERE id = $1`, [id]);
      const before = (await row()).rows;
      // Only the campaign's type decides, so the bodies don't matter.
      const writes: [string, () => Promise<unknown>][] = [
        ['update', () => svc.update(ws, id, { name: 'X' })],
        ['remove', () => svc.remove(ws, id)],
        ['launch', () => svc.launch(ws, id, w.ownerId)],
        ['pause', () => svc.pause(ws, id)],
        ['resume', () => svc.resume(ws, id, w.ownerId)],
        ['duplicate', () => svc.duplicate(ws, w.ownerId, id)],
        ['addDay', () => svc.addDay(ws, id, day)],
        ['duplicateDay', () => svc.duplicateDay(ws, id, day, day)],
        ['removeDay', () => svc.removeDay(ws, id, day)],
        ['setDaySkip', () => svc.setDaySkip(ws, id, day, true)],
        ['addEvent', () => svc.addEvent(ws, id, event as never)],
        [
          'updateEvent',
          () => svc.updateEvent(ws, id, event as never, w.ownerId),
        ],
        ['removeEvent', () => svc.removeEvent(ws, id, event)],
        ['setSync', () => svc.setSync(ws, id, { mode: 'off' } as never)],
        [
          'setEventOwn',
          () => svc.setEventOwn(ws, id, event as never, w.ownerId),
        ],
        ['generateAi', () => svc.generateAi(ws, id, day, event.channelId)],
      ];
      for (const [name, write] of writes) {
        const err: unknown = await write().then(
          () => `${name} did not refuse`,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ConflictException);
      }

      // Evergreen and the composer look the campaign up themselves.
      type Lookup = {
        loadOwnedCampaign(w: string, c: string): Promise<unknown>;
      };
      for (const service of [EvergreenService, EvergreenScoringService]) {
        const lookup = service.prototype as unknown as Lookup;
        await expect(lookup.loadOwnedCampaign(ws, id)).rejects.toBeInstanceOf(
          NotFoundException,
        );
      }
      await expect(
        assertCampaignInWorkspace(w.db, ws, id),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect((await row()).rows).toEqual(before);
    }));
});
