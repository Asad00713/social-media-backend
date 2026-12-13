/* eslint-disable @typescript-eslint/require-await -- test doubles are loosely typed */
import 'reflect-metadata';
import { NotFoundException, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { ThrottlerGuard } from '@nestjs/throttler';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';
import { fakeSender } from './testing/fake-sender';
import { AdminMarketingSyncController } from './admin-marketing-sync.controller';
import {
  MarketingEmailsController,
  UpdateMarketingEmailsDto,
  marketingEmailsTracker,
} from './marketing-emails.controller';
import { MarketingEmailsService } from './marketing-emails.service';

const UID = '11111111-1111-4111-8111-111111111111';

function emailsHarness(
  state: {
    optOutAt: Date | null;
    source: 'user' | 'sender' | 'admin' | null;
  } | null,
  token: string | null = 'tok',
) {
  let current = state;
  const repo = {
    getMarketingEmails: jest.fn(async () => current),
    optOut: jest.fn(async () => {
      if (!current || current.optOutAt) return false;
      current = { optOutAt: new Date('2026-12-13T10:00:00Z'), source: 'user' };
      return true;
    }),
    optIn: jest.fn(async () => {
      if (!current || !current.optOutAt) return false;
      current = { optOutAt: null, source: null };
      return true;
    }),
  };
  const queue = { enqueueNow: jest.fn(async () => undefined) };
  const svc = new MarketingEmailsService(
    repo as never,
    queue as never,
    fakeSender({ token }).client,
  );
  return { svc, repo, queue };
}

describe('GET/PUT /users/me/marketing-emails', () => {
  it('a never-opted-out user reads subscribed with nulls', async () => {
    const { svc } = emailsHarness({ optOutAt: null, source: null });
    await expect(svc.get(UID)).resolves.toEqual({
      subscribed: true,
      updatedAt: null,
      source: null,
    });
  });

  it('an unknown user is a 404', async () => {
    const { svc } = emailsHarness(null);
    await expect(svc.get(UID)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('off: writes the opt-out with source user and enqueues an immediate job', async () => {
    const { svc, repo, queue } = emailsHarness({
      optOutAt: null,
      source: null,
    });
    await expect(svc.set(UID, false)).resolves.toEqual({
      subscribed: false,
      updatedAt: '2026-12-13T10:00:00.000Z',
      source: 'user',
    });
    expect(repo.optOut).toHaveBeenCalledWith(UID);
    expect(queue.enqueueNow).toHaveBeenCalledWith(UID);
  });

  it('on: the re-opt-in path, clears both columns and enqueues', async () => {
    const { svc, repo, queue } = emailsHarness({
      optOutAt: new Date('2026-12-01T00:00:00Z'),
      source: 'sender',
    });
    await expect(svc.set(UID, true)).resolves.toEqual({
      subscribed: true,
      updatedAt: null,
      source: null,
    });
    expect(repo.optIn).toHaveBeenCalledWith(UID);
    expect(queue.enqueueNow).toHaveBeenCalledWith(UID);
  });

  it('no change -> no job', async () => {
    const { svc, queue } = emailsHarness({ optOutAt: null, source: null });
    await svc.set(UID, true);
    expect(queue.enqueueNow).not.toHaveBeenCalled();
  });

  it('disabled mode: the toggle still writes the DB, nothing is queued', async () => {
    const { svc, repo, queue } = emailsHarness(
      { optOutAt: null, source: null },
      null,
    );
    await expect(svc.set(UID, false)).resolves.toMatchObject({
      subscribed: false,
    });
    expect(repo.optOut).toHaveBeenCalled();
    expect(queue.enqueueNow).not.toHaveBeenCalled();
  });

  it('a queue failure does not fail the request (the cron catches up)', async () => {
    const { svc, queue } = emailsHarness({ optOutAt: null, source: null });
    queue.enqueueNow.mockRejectedValueOnce(new Error('redis down'));
    await expect(svc.set(UID, false)).resolves.toMatchObject({
      subscribed: false,
    });
  });

  it('the DTO takes exactly a boolean `subscribed`', async () => {
    const ok = await validate(
      plainToInstance(UpdateMarketingEmailsDto, { subscribed: false }),
    );
    expect(ok).toEqual([]);
    const bad = await validate(
      plainToInstance(UpdateMarketingEmailsDto, { subscribed: 'no' }),
    );
    expect(bad).not.toEqual([]);
  });

  it('routes: users/me + JWT, PUT throttled per user', () => {
    expect(Reflect.getMetadata('path', MarketingEmailsController)).toBe(
      'users/me',
    );
    expect(
      Reflect.getMetadata(GUARDS_METADATA, MarketingEmailsController),
    ).toEqual([JwtAuthGuard]);
    const put = Reflect.get(
      MarketingEmailsController.prototype,
      'update',
    ) as object;
    const get = Reflect.get(
      MarketingEmailsController.prototype,
      'get',
    ) as object;
    expect(Reflect.getMetadata('path', put)).toBe('marketing-emails');
    expect(Reflect.getMetadata('method', put)).toBe(RequestMethod.PUT);
    expect(Reflect.getMetadata('path', get)).toBe('marketing-emails');
    expect(Reflect.getMetadata('method', get)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(GUARDS_METADATA, put)).toEqual([ThrottlerGuard]);
    expect(marketingEmailsTracker({ user: { userId: UID } })).toBe(
      `marketing-emails:${UID}`,
    );
    expect(() => marketingEmailsTracker({})).toThrow();
  });
});

describe('/admin/marketing-sync', () => {
  function adminHarness(enabled = true) {
    const repo = {
      lastRun: jest.fn(async (kind: string) =>
        kind === 'push'
          ? {
              id: 1,
              kind: 'push',
              startedAt: new Date('2026-12-13T10:00:00Z'),
              finishedAt: new Date('2026-12-13T10:00:02Z'),
              status: 'ok',
              pushed: 12,
              failed: 0,
              error: null,
            }
          : null,
      ),
      counts: jest.fn(async () => ({
        eligible: 10,
        synced: 7,
        pending: 2,
        failed: 1,
        optedOut: 1,
        removed: 3,
      })),
    };
    const push = { runPush: jest.fn(async () => ({ queued: 4 })), enabled };
    const audit = { record: jest.fn(async () => undefined) };
    Object.assign(repo, { resetFailedAttempts: jest.fn(async () => 3) });
    const ctl = new AdminMarketingSyncController(
      repo as never,
      push as never,
      audit as never,
    );
    return { ctl, repo, push, audit };
  }

  it('status returns the contract shape', async () => {
    const { ctl } = adminHarness();
    await expect(ctl.status()).resolves.toEqual({
      enabled: true,
      lastPush: {
        at: '2026-12-13T10:00:00.000Z',
        status: 'ok',
        pushed: 12,
        failed: 0,
        error: null,
      },
      lastReverse: null,
      counts: {
        eligible: 10,
        synced: 7,
        pending: 2,
        failed: 1,
        optedOut: 1,
        removed: 3,
      },
    });
  });

  it('status reports enabled:false in disabled mode', async () => {
    const { ctl } = adminHarness(false);
    await expect(ctl.status()).resolves.toMatchObject({ enabled: false });
  });

  it('run: 202, returns {queued}, and is audit-logged after it succeeds', async () => {
    const { ctl, audit } = adminHarness();
    await expect(ctl.run({ userId: 'admin-1' })).resolves.toEqual({
      queued: 4,
    });
    expect(audit.record).toHaveBeenCalledWith({
      action: 'marketing_sync.run',
      actorId: 'admin-1',
      targetType: 'system',
      targetId: 'marketing-sync',
      targetLabel: 'Sender marketing sync',
      metadata: { queued: 4, resetFailed: 3 },
    });
    expect(
      Reflect.getMetadata(
        HTTP_CODE_METADATA,
        Reflect.get(AdminMarketingSyncController.prototype, 'run') as object,
      ),
    ).toBe(202);
  });

  it('run resets failed contacts to the fast retry cadence BEFORE the diff', async () => {
    const { ctl, repo, push } = adminHarness();
    const order: string[] = [];
    (
      repo as unknown as { resetFailedAttempts: jest.Mock }
    ).resetFailedAttempts.mockImplementation(async () => {
      order.push('reset');
      return 3;
    });
    push.runPush.mockImplementation(async () => {
      order.push('push');
      return { queued: 4 };
    });
    await ctl.run({ userId: 'admin-1' });
    expect(order).toEqual(['reset', 'push']);
  });

  it('a failed run writes no audit row', async () => {
    const { ctl, push, audit } = adminHarness();
    push.runPush.mockRejectedValueOnce(new Error('db down'));
    await expect(ctl.run({ userId: 'admin-1' })).rejects.toThrow('db down');
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('is behind JWT + SuperAdmin like the other /admin routes', () => {
    expect(Reflect.getMetadata('path', AdminMarketingSyncController)).toBe(
      'admin/marketing-sync',
    );
    expect(
      Reflect.getMetadata(GUARDS_METADATA, AdminMarketingSyncController),
    ).toEqual([JwtAuthGuard, SuperAdminGuard]);
  });
});
