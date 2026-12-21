import { Logger } from '@nestjs/common';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import type { ScheduledInboxMessage } from '../../drizzle/schema/scheduled-inbox-messages.schema';
import type { WorkspaceRole } from '../../workspace-members/role-capabilities';
import type { WorkspaceRoleService } from '../../workspace-members/workspace-role.service';
import type { InboxService } from '../inbox.service';
import type { ScheduledMessagesService } from '../services/scheduled-messages.service';
import type { ConversationResyncService } from '../conversations/services/conversation-resync.service';
import {
  ScheduledInboxProcessor,
  type ScheduledInboxFireJob,
} from './scheduled-inbox.processor';

const WS = '11111111-1111-4111-8111-111111111111';
const fake = <T>(impl: Record<string, unknown>): T => impl as unknown as T;

function row(over: Partial<ScheduledInboxMessage> = {}): ScheduledInboxMessage {
  return {
    id: 's1',
    workspaceId: WS,
    channelId: 4,
    type: 'dm',
    threadKey: '4:pg:9',
    text: 'hi',
    createdByUserId: 'u1',
    parentItemId: null,
    attachments: [],
    ...over,
  } as ScheduledInboxMessage;
}

function setup(role: WorkspaceRole | null, claimed = row()) {
  const scheduled = {
    claimForFire: jest.fn().mockResolvedValue(claimed),
    markSent: jest.fn().mockResolvedValue(undefined),
    markFailed: jest.fn().mockResolvedValue(undefined),
    resetToPendingForRetry: jest.fn().mockResolvedValue(undefined),
    undoWaitUntil: jest.fn().mockResolvedValue(null),
  };
  const inbox = {
    sendDm: jest.fn().mockResolvedValue({ id: 'item-1' }),
    reply: jest.fn().mockResolvedValue({ id: 'item-2' }),
    commentOnPost: jest.fn().mockResolvedValue({ id: 'item-3' }),
  };
  const roles = { getRole: jest.fn().mockResolvedValue(role) };
  const resync = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const processor = new ScheduledInboxProcessor(
    fake<ScheduledMessagesService>(scheduled),
    fake<InboxService>(inbox),
    fake<WorkspaceRoleService>(roles),
    fake<ConversationResyncService>(resync),
  );
  const job = fake<Job<ScheduledInboxFireJob>>({
    id: 'j1',
    name: 'fire',
    data: { scheduledId: 's1' },
    attemptsMade: 0,
    timestamp: Date.now(),
    opts: { attempts: 3 },
  });
  return { processor, scheduled, inbox, roles, resync, job };
}

describe('ScheduledInboxProcessor capability at fire', () => {
  it('fails a reply whose creator was demoted to GUEST, without retry and without sending', async () => {
    const { processor, scheduled, inbox, roles, job } = setup('GUEST');

    await expect(processor.process(job)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    expect(roles.getRole).toHaveBeenCalledWith(WS, 'u1');
    expect(scheduled.markFailed).toHaveBeenCalledWith(
      's1',
      'The person who scheduled this can no longer reply in this workspace',
    );
    expect(scheduled.resetToPendingForRetry).not.toHaveBeenCalled();
    expect(inbox.sendDm).not.toHaveBeenCalled();
    expect(inbox.reply).not.toHaveBeenCalled();
    expect(inbox.commentOnPost).not.toHaveBeenCalled();
  });

  it('fails a reply whose creator left the workspace', async () => {
    const { processor, scheduled, inbox, job } = setup(null);

    await expect(processor.process(job)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(scheduled.markFailed).toHaveBeenCalledTimes(1);
    expect(inbox.sendDm).not.toHaveBeenCalled();
  });

  it('sends for a MEMBER, a voice note staying a voice note', async () => {
    const claimed = row({
      attachments: [
        {
          kind: 'voice',
          url: 'https://cdn.example.test/v.ogg',
          contentType: 'audio/ogg',
          thumbnailUrl: null,
        },
        {
          kind: 'image',
          url: 'https://cdn.example.test/a.png',
          contentType: null,
          thumbnailUrl: null,
        },
      ],
    });
    const { processor, scheduled, inbox, job } = setup('MEMBER', claimed);

    await processor.process(job);

    expect(inbox.sendDm).toHaveBeenCalledWith(WS, 'u1', '4:pg:9', 'hi', [
      {
        kind: 'voice',
        url: 'https://cdn.example.test/v.ogg',
        contentType: 'audio/ogg',
      },
      {
        kind: 'image',
        url: 'https://cdn.example.test/a.png',
        contentType: 'application/octet-stream',
      },
    ]);
    expect(scheduled.markSent).toHaveBeenCalledWith('s1', 'item-1');
    expect(scheduled.markFailed).not.toHaveBeenCalled();
  });

  it('sends a scheduled file with the name and size it was stored with', async () => {
    const claimed = row({
      attachments: [
        {
          kind: 'file',
          url: 'https://cdn.example.test/3f9a.pdf',
          contentType: 'application/pdf',
          thumbnailUrl: null,
          name: 'Q3 report.pdf',
          size: 48213,
        },
      ],
    });
    const { processor, inbox, job } = setup('MEMBER', claimed);

    await processor.process(job);

    expect(inbox.sendDm).toHaveBeenCalledWith(WS, 'u1', '4:pg:9', 'hi', [
      {
        kind: 'file',
        url: 'https://cdn.example.test/3f9a.pdf',
        contentType: 'application/pdf',
        name: 'Q3 report.pdf',
        size: 48213,
      },
    ]);
  });

  it('still retries an ordinary send error', async () => {
    const { processor, scheduled, inbox, job } = setup('ADMIN');
    inbox.sendDm.mockRejectedValue(new Error('network'));

    await expect(processor.process(job)).rejects.toThrow('network');
    expect(scheduled.resetToPendingForRetry).toHaveBeenCalledWith(
      's1',
      'network',
    );
    expect(scheduled.markFailed).not.toHaveBeenCalled();
  });
});

describe('ScheduledInboxProcessor after delivery (I1)', () => {
  const silence = () =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

  it.each([
    ['dm', row(), 'sendDm'],
    [
      'nested reply',
      row({ type: 'comment', parentItemId: 'p-1', threadKey: '4:post' }),
      'reply',
    ],
    [
      'top-level comment',
      row({ type: 'comment', threadKey: '4:post' }),
      'commentOnPost',
    ],
  ] as const)(
    '%s: a failing markSent never resets to pending nor rethrows into a retry',
    async (_n, claimed, method) => {
      const { processor, scheduled, inbox, resync, job } = setup(
        'MEMBER',
        claimed,
      );
      scheduled.markSent.mockRejectedValue(new Error('db blip'));
      silence();

      await expect(processor.process(job)).resolves.toEqual({ ok: true });

      expect(inbox[method]).toHaveBeenCalledTimes(1);
      expect(scheduled.markSent).toHaveBeenCalled();
      expect(scheduled.resetToPendingForRetry).not.toHaveBeenCalled();
      expect(scheduled.markFailed).not.toHaveBeenCalled();
      expect(resync.enqueue).toHaveBeenCalledWith(WS, claimed.threadKey);
    },
  );

  it('a send delivered without our copy (id "") is marked sent with no item id', async () => {
    const { processor, scheduled, inbox, job } = setup('MEMBER');
    inbox.sendDm.mockResolvedValue({ id: '' });

    await expect(processor.process(job)).resolves.toEqual({ ok: true });

    expect(scheduled.markSent).toHaveBeenCalledWith('s1', null);
    expect(scheduled.resetToPendingForRetry).not.toHaveBeenCalled();
  });

  it('a failure BEFORE delivery still retries', async () => {
    const { processor, scheduled, inbox, job } = setup('MEMBER');
    inbox.sendDm.mockRejectedValue(new Error('platform 500'));
    silence();

    await expect(processor.process(job)).rejects.toThrow('platform 500');
    expect(scheduled.resetToPendingForRetry).toHaveBeenCalledTimes(1);
    expect(scheduled.markSent).not.toHaveBeenCalled();
  });
});

describe('ScheduledInboxProcessor: a channel disconnected inside its undo window', () => {
  it('waits for the window instead of failing, without burning an attempt', async () => {
    const { processor, scheduled, inbox, job } = setup('ADMIN');
    const until = new Date(Date.now() + 9 * 60_000);
    scheduled.undoWaitUntil.mockResolvedValue(until);
    const moveToDelayed = jest.fn().mockResolvedValue(undefined);
    Object.assign(job, { moveToDelayed });

    await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(
      DelayedError,
    );
    expect(moveToDelayed).toHaveBeenCalledWith(until.getTime(), 'tok');
    expect(scheduled.resetToPendingForRetry).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('disconnected'),
    );
    expect(scheduled.markFailed).not.toHaveBeenCalled();
    expect(inbox.sendDm).not.toHaveBeenCalled();
    expect(inbox.reply).not.toHaveBeenCalled();
  });
});

describe('ScheduledInboxProcessor: a scheduled DM that replies to one message', () => {
  const PARENT = '22222222-2222-4222-8222-222222222222';

  it('fires with the reply target, sending without it if the parent is gone by then', async () => {
    const { processor, inbox, scheduled, job } = setup(
      'MEMBER',
      row({ parentItemId: PARENT }),
    );
    await processor.process(job);
    expect(inbox.sendDm).toHaveBeenCalledWith(
      WS,
      'u1',
      '4:pg:9',
      'hi',
      undefined,
      { replyToItemId: PARENT, replyIfPresent: true },
    );
    expect(scheduled.markSent).toHaveBeenCalledWith('s1', 'item-1');
  });

  it('a parent hard-deleted before it fires (FK set null) sends as a plain message', async () => {
    const { processor, inbox, scheduled, job } = setup(
      'MEMBER',
      row({ parentItemId: null }),
    );
    await processor.process(job);
    expect(inbox.sendDm.mock.calls[0]).toHaveLength(5);
    expect(scheduled.markFailed).not.toHaveBeenCalled();
  });
});
