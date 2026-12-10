/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- test doubles are loosely typed */
import { newApprovalRequest } from '../../lib/draft-approval';
import { DraftApprovalService } from './draft-approval.service';

/**
 * QA #19: when a content edit sends a scheduled post back to drafts, the
 * scheduling service writes the fresh request with the edit; this tells the
 * approvers about it, the way asking for approval does.
 */
const WS = '11111111-1111-4111-8111-111111111111';
const POST = '22222222-2222-4222-8222-222222222222';

function setup(row: Record<string, any> | null) {
  const db = {
    select: () => ({
      from: () => {
        const chain: any = {
          where: () => chain,
          limit: () => chain,
          then: (ok: (v: unknown) => unknown) =>
            Promise.resolve(row ? [row] : []).then(ok),
        };
        return chain;
      },
    }),
  };
  // The workspace's live channel: open boards and planners refresh on it.
  const realtime = { emit: jest.fn() };
  const service = new DraftApprovalService(
    db as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    undefined,
    undefined,
    realtime as any,
  );
  const notifyApprovers = jest
    .spyOn(service as any, 'notifyApprovers')
    .mockResolvedValue(undefined);
  return { service, notifyApprovers, realtime };
}

const draftRow = (metadata: Record<string, unknown>) => ({
  id: POST,
  status: 'draft',
  createdById: 'owner',
  content: 'edited',
  mediaItems: [],
  platformContent: {},
  targets: [],
  metadata,
  scheduledAt: new Date(),
  versionMicros: '1',
});

describe('DraftApprovalService.notifySentBack', () => {
  it('announces the pending approval live, like every other request', async () => {
    const request = newApprovalRequest('member');
    const h = setup(draftRow({ approval: request }));
    await h.service.notifySentBack(WS, POST);
    expect(h.realtime.emit).toHaveBeenCalledWith(
      WS,
      'approval.changed',
      expect.objectContaining({
        workspaceId: WS,
        postId: POST,
        state: 'pending',
        scheduled: false,
        actorId: 'member',
      }),
    );
  });

  it('announces nothing when there is no pending request', async () => {
    const h = setup(draftRow({}));
    await h.service.notifySentBack(WS, POST);
    expect(h.realtime.emit).not.toHaveBeenCalled();
  });

  it('tells the approvers, as the editor, at the request time', async () => {
    const request = newApprovalRequest('member');
    const h = setup(draftRow({ approval: request }));
    await h.service.notifySentBack(WS, POST);
    expect(h.notifyApprovers).toHaveBeenCalledWith(
      WS,
      expect.objectContaining({ id: POST }),
      'member',
      request.requestedAt,
    );
  });

  it('does nothing for a post with no pending request', async () => {
    const h = setup(draftRow({}));
    await h.service.notifySentBack(WS, POST);
    expect(h.notifyApprovers).not.toHaveBeenCalled();
  });

  it('does nothing for a post that is not a draft any more', async () => {
    const h = setup({
      ...draftRow({ approval: newApprovalRequest('member') }),
      status: 'scheduled',
    });
    await h.service.notifySentBack(WS, POST);
    expect(h.notifyApprovers).not.toHaveBeenCalled();
  });

  it('never throws: a failed lookup is logged, the edit already happened', async () => {
    const h = setup(null);
    (h.service as any).db = {
      select: () => {
        throw new Error('db gone');
      },
    };
    await expect(h.service.notifySentBack(WS, POST)).resolves.toBeUndefined();
  });
});
