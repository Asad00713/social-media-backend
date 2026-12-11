/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await -- test doubles are loosely typed */
import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ComposerController } from './composer.controller';

/**
 * The approvals board and the "Approvals off" confirm count. Their
 * capabilities are pinned in posts/workspace-guards.spec.ts; this pins the
 * routes the frontend calls and what each hands its service.
 */
function make() {
  const approvalsList = {
    list: jest.fn(async () => ({ scope: 'mine' })),
    pendingCount: jest.fn(async () => ({ pending: 4 })),
  };
  const controller = new ComposerController(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    approvalsList as any,
    {} as any,
  );
  return { controller, approvalsList };
}

const proto = ComposerController.prototype as unknown as Record<
  string,
  object
>;

describe('ComposerController approvals routes', () => {
  it.each([
    ['listApprovals', 'approvals'],
    ['countPendingApprovals', 'approvals/pending-count'],
  ])('%s is GET %s', (handler, path) => {
    expect(Reflect.getMetadata(PATH_METADATA, proto[handler])).toBe(path);
    expect(Reflect.getMetadata(METHOD_METADATA, proto[handler])).toBe(
      RequestMethod.GET,
    );
  });

  it('lists the board for the caller, with their role', async () => {
    const { controller, approvalsList } = make();
    await expect(
      controller.listApprovals('w1', { userId: 'u1' }, 'MEMBER'),
    ).resolves.toEqual({ scope: 'mine' });
    expect(approvalsList.list).toHaveBeenCalledWith('w1', 'u1', 'MEMBER');
  });

  it('answers the pending count, with the caller role', async () => {
    const { controller, approvalsList } = make();
    await expect(controller.countPendingApprovals('w1', 'ADMIN')).resolves.toEqual(
      { pending: 4 },
    );
    expect(approvalsList.pendingCount).toHaveBeenCalledWith('w1', 'ADMIN');
  });
});
