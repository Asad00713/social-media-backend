/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await -- test doubles are loosely typed */
import { ComposerController } from './composer.controller';

/**
 * The schedule route hands the caller's role to the scheduling service (an
 * edit by a member or an admin can send a scheduled post back for approval;
 * the owner never asks), and tells the approvers when it did.
 */
function make(result: Record<string, unknown>) {
  const scheduling = {
    schedule: jest.fn(async () => result),
    cancel: jest.fn(async () => ({ success: true })),
  };
  const approvals = { notifySentBack: jest.fn(async () => undefined) };
  const controller = new ComposerController(
    {} as any,
    {} as any,
    scheduling as any,
    {} as any,
    approvals as any,
    {} as any,
    {} as any,
  );
  return { controller, scheduling, approvals };
}

const dto = { draftId: 'd1' } as any;

describe('ComposerController schedule and unschedule', () => {
  it('passes the role and tells the approvers when this call sent the edit back', async () => {
    const sentBack = {
      postId: 'd1',
      scheduledAt: '2026-12-11T10:00:00.000Z',
      status: 'draft',
      movedToDrafts: true,
      approvalRequested: true,
    };
    const h = make({ ...sentBack, notifyApprovers: true });
    // The internal flag never reaches the client.
    await expect(
      h.controller.schedule('w1', { userId: 'u1' }, dto, 'MEMBER'),
    ).resolves.toEqual(sentBack);
    expect(h.scheduling.schedule).toHaveBeenCalledWith(
      'w1',
      'u1',
      dto,
      'MEMBER',
    );
    expect(h.approvals.notifySentBack).toHaveBeenCalledWith('w1', 'd1');
  });

  it('a repeat submit that found the post already sent back tells nobody', async () => {
    const h = make({
      postId: 'd1',
      scheduledAt: '2026-12-11T10:00:00.000Z',
      status: 'draft',
      movedToDrafts: true,
      approvalRequested: true,
    });
    await h.controller.schedule('w1', { userId: 'u1' }, dto, 'MEMBER');
    expect(h.approvals.notifySentBack).not.toHaveBeenCalled();
  });

  it('a plain schedule tells nobody', async () => {
    const h = make({ postId: 'd1', scheduledAt: 'x', status: 'scheduled' });
    await h.controller.schedule('w1', { userId: 'u1' }, dto, 'MEMBER');
    expect(h.approvals.notifySentBack).not.toHaveBeenCalled();
  });

  it('unschedule passes the caller and role', async () => {
    const h = make({});
    await h.controller.cancelSchedule('w1', 'd1', { userId: 'u1' }, 'MEMBER');
    expect(h.scheduling.cancel).toHaveBeenCalledWith(
      'w1',
      'd1',
      'u1',
      'MEMBER',
    );
  });
});
