import 'reflect-metadata';

jest.mock('../../drizzle/db', () => ({ db: {} }));

import { ScheduledMessagesService } from './scheduled-messages.service';
import type { ScheduledInboxMessage } from '../../drizzle/schema/scheduled-inbox-messages.schema';
import type { ScheduledDto } from '../conversations/dto/contract';

/**
 * A scheduled DM stores the message it replies to in parent_item_id, the
 * column a scheduled comment uses for the comment it sits under. The two
 * meanings must not share one wire field: the reply box matches
 * `parentItemId` against its comment target, and realtime reads it as the
 * comment to refetch. A DM's target goes out as `replyToItemId`.
 */

const row = (
  over: Partial<ScheduledInboxMessage> = {},
): ScheduledInboxMessage =>
  ({
    id: 's1',
    workspaceId: 'w1',
    channelId: 7,
    type: 'dm',
    threadKey: '7:conv1',
    parentItemId: 'parent-dm-1',
    platformPostId: null,
    conversationId: 'conv1',
    inboxConversationId: 'c1',
    targetLabel: null,
    text: 'later',
    scheduledAt: new Date('2026-12-22T09:00:00.000Z'),
    timezone: null,
    status: 'pending',
    createdByUserId: null,
    sentInboxItemId: null,
    errorMessage: null,
    attachments: [],
    createdAt: new Date('2026-12-21T09:00:00.000Z'),
    updatedAt: new Date('2026-12-21T09:00:00.000Z'),
    ...over,
  }) as ScheduledInboxMessage;

function makeService() {
  const realtime = {
    timelineAppended: jest.fn(),
    conversationChanged: jest.fn(),
    countsChanged: jest.fn(),
  };
  const svc = new ScheduledMessagesService(
    {} as never,
    {} as never,
    {} as never,
    realtime as never,
  );
  return { svc, realtime };
}

describe('scheduled DM reply target on the wire', () => {
  it('a DM sends its reply target as replyToItemId, never as parentItemId', () => {
    const { svc } = makeService();
    const dto = svc.toScheduledDto(row(), null);
    expect(dto.parentItemId).toBeNull();
    expect(dto.replyToItemId).toBe('parent-dm-1');
  });

  it('a DM with no reply target has both null', () => {
    const { svc } = makeService();
    const dto = svc.toScheduledDto(row({ parentItemId: null }), null);
    expect(dto.parentItemId).toBeNull();
    expect(dto.replyToItemId).toBeNull();
  });

  it('a comment keeps parentItemId and has no reply target', () => {
    const { svc } = makeService();
    const dto = svc.toScheduledDto(
      row({ type: 'comment', parentItemId: 'comment-1' }),
      null,
    );
    expect(dto.parentItemId).toBe('comment-1');
    expect(dto.replyToItemId).toBeNull();
  });

  it('realtime names no comment for a DM reply', async () => {
    const { svc, realtime } = makeService();
    const r = row();
    const presented = svc.toScheduledDto(r, null) as ScheduledDto;
    await (
      svc as unknown as {
        announce: (r: ScheduledInboxMessage, p: ScheduledDto) => Promise<void>;
      }
    ).announce(r, presented);
    expect(realtime.timelineAppended).toHaveBeenCalledTimes(1);
    const [, , entry, commentId] = realtime.timelineAppended.mock
      .calls[0] as unknown[];
    expect(commentId).toBeNull();
    expect(entry).toMatchObject({
      parentItemId: null,
      replyToItemId: 'parent-dm-1',
    });
  });

  it('realtime still names the comment for a scheduled comment reply', async () => {
    const { svc, realtime } = makeService();
    const r = row({ type: 'comment', parentItemId: 'comment-1' });
    const presented = svc.toScheduledDto(r, null) as ScheduledDto;
    await (
      svc as unknown as {
        announce: (r: ScheduledInboxMessage, p: ScheduledDto) => Promise<void>;
      }
    ).announce(r, presented);
    const [, , , commentId] = realtime.timelineAppended.mock
      .calls[0] as unknown[];
    expect(commentId).toBe('comment-1');
  });
});
