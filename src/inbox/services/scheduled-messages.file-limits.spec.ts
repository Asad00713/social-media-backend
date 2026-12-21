import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';

const insert = jest.fn(() => {
  throw new Error('nothing may be stored');
});
const update = jest.fn(() => {
  throw new Error('nothing may be stored');
});
jest.mock('../../drizzle/db', () => ({ db: { insert, update } }));

import { ScheduledMessagesService } from './scheduled-messages.service';
import type { ScheduledInboxMessage } from '../../drizzle/schema/scheduled-inbox-messages.schema';
import type { CreateScheduledMessageDto } from '../dto/create-scheduled-message.dto';
import type { UpdateScheduledMessageDto } from '../dto/update-scheduled-message.dto';
import type { DmAttachmentDto } from '../dto/send-dm.dto';

// A schedule that would fail when it fires is refused when it is saved: a
// file over the platform's limit is the same 400 the send gives.

const PHOTO_6MB = {
  kind: 'image',
  url: 'https://pub.r2.dev/inbox/images/a.jpg',
  contentType: 'image/jpeg',
  name: 'a.jpg',
  size: 6_000_000,
} as DmAttachmentDto;

interface Internals {
  assertWorkspaceAccess(): Promise<void>;
  findConversation(): Promise<unknown>;
  resolveTarget(): Promise<unknown>;
  loadOrThrow(): Promise<ScheduledInboxMessage>;
  platformsOf(): Promise<Map<number, string>>;
}

function makeService(platform: string) {
  const svc = new ScheduledMessagesService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const i = svc as unknown as Internals;
  i.assertWorkspaceAccess = () => Promise.resolve();
  i.findConversation = () =>
    Promise.resolve({
      id: 'c1',
      kind: 'dm',
      threadKey: '7:conv',
      replyWindowClosesAt: null,
    });
  i.resolveTarget = () =>
    Promise.resolve({
      channelId: 7,
      platform,
      platformPostId: null,
      conversationId: 'conv',
      parentItemId: null,
      parentThreadKey: null,
    });
  i.loadOrThrow = () =>
    Promise.resolve({
      id: 's1',
      type: 'dm',
      channelId: 7,
      conversationId: 'conv',
      status: 'pending',
    } as ScheduledInboxMessage);
  i.platformsOf = () => Promise.resolve(new Map([[7, platform]]));
  return svc;
}

const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();

async function refusal(p: Promise<unknown>): Promise<BadRequestException> {
  try {
    await p;
  } catch (e) {
    return e as BadRequestException;
  }
  throw new Error('expected a 400');
}

beforeEach(() => {
  insert.mockClear();
  update.mockClear();
});

describe('scheduled DM file limits', () => {
  it('create: a 6 MB photo for WhatsApp is refused with the copy and not stored', async () => {
    const svc = makeService('whatsapp');
    const err = await refusal(
      svc.create('w1', 'u1', {
        inboxConversationId: 'c1',
        sendAt: inAnHour(),
        text: 'later',
        attachments: [PHOTO_6MB],
      } as CreateScheduledMessageDto),
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('WhatsApp takes photos up to 5 MB.');
    expect(insert).not.toHaveBeenCalled();
  });

  it('create: the same photo for Telegram gets past the check', async () => {
    const svc = makeService('telegram');
    // The insert stub throws: reaching it means the limit check passed.
    await expect(
      svc.create('w1', 'u1', {
        inboxConversationId: 'c1',
        sendAt: inAnHour(),
        text: 'later',
        attachments: [PHOTO_6MB],
      } as CreateScheduledMessageDto),
    ).rejects.toThrow('nothing may be stored');
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('update: new attachments over the limit are refused and not stored', async () => {
    const svc = makeService('whatsapp');
    const err = await refusal(
      svc.update('w1', 'u1', 's1', {
        attachments: [PHOTO_6MB],
      } as UpdateScheduledMessageDto),
    );
    expect(err.message).toBe('WhatsApp takes photos up to 5 MB.');
    expect(update).not.toHaveBeenCalled();
  });
});
