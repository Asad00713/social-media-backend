/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return -- test doubles are loosely typed */
import 'reflect-metadata';
import { Job } from 'bullmq';
import {
  PROCESSOR_METADATA,
  WORKER_METADATA,
} from '@nestjs/bullmq/dist/bull.constants';
import { fakeRepo, fakeSender, syncRow } from '../testing/fake-sender';
import {
  MAX_FAILED_ATTEMPTS,
  buildPayload,
  hashPayload,
  optOutHash,
} from './marketing-payload';
import {
  BACKFILL_PRIORITY,
  MARKETING_JOB,
  MarketingSyncQueue,
  marketingJobId,
} from './marketing-sync.queue';
import { MarketingPushService } from './marketing-push.service';
import { MarketingReverseService } from './marketing-reverse.service';
import { MarketingSyncProcessor } from './marketing-sync.processor';
import { MarketingSyncScheduler } from './marketing-sync.scheduler';
import { QUEUES } from '../../queue/queue.module';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

function fakeQueue() {
  return {
    addBulk: jest.fn(async (jobs: unknown[]) => jobs),
    add: jest.fn(async () => ({})),
    remove: jest.fn(async () => 1),
  };
}

function syncedRow(userId: string, email: string) {
  const r = syncRow({ userId, email });
  return {
    ...r,
    contactExists: true,
    contactEmail: email,
    contactStatus: 'synced' as const,
    contactHash: hashPayload(buildPayload(r)),
  };
}

describe('marketingJobId', () => {
  it('is one id per user that BullMQ accepts as a custom id', () => {
    const id = marketingJobId(A);
    expect(id).toBe(`marketing-user-${A}`);
    // BullMQ refuses a custom id with ':' unless it splits into exactly 3,
    // and plans to refuse every ':' in its next major. None here.
    expect(id).not.toContain(':');
    // BullMQ's own validator, run on the real option shape.
    const validate = (jobId: string) =>
      (
        Job.prototype as unknown as {
          validateOptions(this: unknown, data: unknown): void;
        }
      ).validateOptions.call(
        { name: MARKETING_JOB, opts: { jobId } },
        { data: {} },
      );
    expect(() => validate('a:b')).toThrow('Custom Id cannot contain :');
    expect(() => validate(id)).not.toThrow();
  });
});

describe('MarketingSyncQueue', () => {
  it('bulk-enqueues with a per-user jobId, low priority, removed when done', async () => {
    const q = fakeQueue();
    const queue = new MarketingSyncQueue(q as never);
    await expect(queue.enqueueMany([A, B])).resolves.toEqual({
      queued: 2,
      failed: 0,
    });
    const jobs = q.addBulk.mock.calls[0][0] as Array<{
      name: string;
      data: unknown;
      opts: Record<string, unknown>;
    }>;
    expect(jobs.map((j) => j.opts.jobId)).toEqual([
      marketingJobId(A),
      marketingJobId(B),
    ]);
    expect(jobs[0]).toMatchObject({
      name: MARKETING_JOB,
      data: { userId: A },
      opts: {
        priority: BACKFILL_PRIORITY,
        removeOnComplete: true,
        removeOnFail: true,
      },
    });
  });

  it('enqueueNow jumps the backfill: drops a waiting job, adds with no priority', async () => {
    const q = fakeQueue();
    const queue = new MarketingSyncQueue(q as never);
    await queue.enqueueNow(A);
    expect(q.remove).toHaveBeenCalledWith(marketingJobId(A));
    const [name, data, opts] = q.add.mock.calls[0] as unknown as [
      string,
      unknown,
      Record<string, unknown>,
    ];
    expect(name).toBe(MARKETING_JOB);
    expect(data).toEqual({ userId: A });
    expect(opts.jobId).toBe(marketingJobId(A));
    expect(opts.priority).toBeUndefined();
  });
});

describe('MarketingPushService', () => {
  it('enqueues only users whose desired state changed, and writes a run row', async () => {
    const sender = fakeSender();
    const repo = fakeRepo([
      syncedRow(A, 'a@example.com'), // unchanged hash
      { ...syncedRow(B, 'b@example.com'), workspaceCount: 5 }, // changed
      syncRow({ userId: C, email: 'c@example.com', optedOut: true }), // never created
    ]);
    const q = fakeQueue();
    const svc = new MarketingPushService(
      sender.client,
      repo,
      new MarketingSyncQueue(q as never),
    );

    await expect(svc.runPush()).resolves.toEqual({ queued: 1 });
    const ids = (
      q.addBulk.mock.calls[0][0] as Array<{ opts: { jobId: string } }>
    ).map((j) => j.opts.jobId);
    expect(ids).toEqual([marketingJobId(B)]);
    expect(repo.startRun).toHaveBeenCalledWith('push');
    expect(repo.finishRun).toHaveBeenCalledWith(1, {
      status: 'ok',
      pushed: 1,
      failed: 0,
      error: null,
    });
    expect(sender.calls).toEqual([]); // the cron only diffs; jobs talk to Sender
  });

  it('unchanged everywhere -> no job at all', async () => {
    const repo = fakeRepo([syncedRow(A, 'a@example.com')]);
    const q = fakeQueue();
    const svc = new MarketingPushService(
      fakeSender().client,
      repo,
      new MarketingSyncQueue(q as never),
    );
    await expect(svc.runPush()).resolves.toEqual({ queued: 0 });
    expect(q.addBulk).not.toHaveBeenCalled();
  });

  it('disabled mode: no query, no run row, no job', async () => {
    const repo = fakeRepo([syncRow()]);
    const q = fakeQueue();
    const svc = new MarketingPushService(
      fakeSender({ token: null }).client,
      repo,
      new MarketingSyncQueue(q as never),
    );
    await expect(svc.runPush()).resolves.toEqual({ queued: 0 });
    expect(repo.loadRows).not.toHaveBeenCalled();
    expect(repo.startRun).not.toHaveBeenCalled();
    expect(q.addBulk).not.toHaveBeenCalled();
  });

  it('a failed enqueue is recorded on the run', async () => {
    const repo = fakeRepo([syncRow()]);
    const q = fakeQueue();
    q.addBulk.mockRejectedValueOnce(new Error('redis down'));
    const svc = new MarketingPushService(
      fakeSender().client,
      repo,
      new MarketingSyncQueue(q as never),
    );
    await expect(svc.runPush()).resolves.toEqual({ queued: 0 });
    expect(repo.finishRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'failed', failed: 1 }),
    );
  });
});

describe('MarketingPushService retry cadence', () => {
  const failedOptOut = (userId: string, attempts: number, recent: boolean) => ({
    ...syncedRow(userId, `${userId.slice(0, 4)}@example.com`),
    optedOut: true,
    contactStatus: 'failed' as const,
    contactAttempts: attempts,
    recentlyAttempted: recent,
  });

  it('retries a failed opt-out every run below the threshold, hourly above it, and never drops it', async () => {
    const repo = fakeRepo([
      failedOptOut(A, MAX_FAILED_ATTEMPTS - 1, true), // fast cadence
      failedOptOut(B, MAX_FAILED_ATTEMPTS + 9, true), // tried within the hour
      failedOptOut(C, MAX_FAILED_ATTEMPTS + 9, false), // an hour has passed
    ]);
    const q = fakeQueue();
    const svc = new MarketingPushService(
      fakeSender().client,
      repo,
      new MarketingSyncQueue(q as never),
    );
    await expect(svc.runPush()).resolves.toEqual({ queued: 2 });
    const ids = (
      q.addBulk.mock.calls[0][0] as Array<{ opts: { jobId: string } }>
    ).map((j) => j.opts.jobId);
    expect(ids).toEqual([marketingJobId(A), marketingJobId(C)]);
  });
});

describe('MarketingReverseService', () => {
  function reverse(
    pages: Array<Array<{ email: string; status: { email: string } }>>,
    token: string | null = 'tok',
  ) {
    const sender = fakeSender({
      token,
      respond: (c) => {
        if (c.method !== 'GET' || !c.path.startsWith('/subscribers'))
          return undefined;
        const page = Number(
          new URLSearchParams(c.path.split('?')[1]).get('page'),
        );
        return {
          status: 200,
          body: {
            data: pages[page - 1] ?? [],
            meta: { last_page: pages.length },
          },
        };
      },
    });
    const repo = fakeRepo([]);
    return {
      svc: new MarketingReverseService(sender.client, repo),
      repo,
      sender,
    };
  }

  it('pages through Sender and opts out unsubscribed, bounced and spam-reported, as source sender', async () => {
    const { svc, repo, sender } = reverse([
      [
        { email: 'A@example.com', status: { email: 'unsubscribed' } },
        { email: 'b@example.com', status: { email: 'active' } },
      ],
      [
        { email: 'c@example.com', status: { email: 'bounced' } },
        { email: 'd@example.com', status: { email: 'spam_reported' } },
      ],
    ]);
    repo.markOptedOutBySender.mockResolvedValueOnce([
      { userId: A, email: 'a@example.com' },
    ]);
    await svc.runReverse();
    expect(sender.calls.map((c) => c.path)).toEqual([
      '/subscribers?page=1&limit=1000',
      '/subscribers?page=2&limit=1000',
    ]);
    const [emails, before] = repo.markOptedOutBySender.mock
      .calls[0] as unknown as [string[], Date];
    expect(emails.sort()).toEqual([
      'a@example.com',
      'c@example.com',
      'd@example.com',
    ]);
    expect(before).toBeInstanceOf(Date);
    // The flipped contact is marked as already unsubscribed in Sender, so the
    // push cron sends nothing more for it.
    expect(repo.markSynced).toHaveBeenCalledWith(A, {
      email: 'a@example.com',
      hash: optOutHash('a@example.com'),
      subscriberId: null,
      clearResubscribe: false,
    });
    expect(repo.finishRun).toHaveBeenCalledWith(1, {
      status: 'ok',
      pushed: 1,
      failed: 0,
      error: null,
    });
  });

  it('never clears an opt-out: an active subscriber produces no write at all', async () => {
    const { svc, repo } = reverse([
      [{ email: 'b@example.com', status: { email: 'active' } }],
    ]);
    await svc.runReverse();
    expect(repo.markOptedOutBySender).not.toHaveBeenCalled();
    expect(repo.markSynced).not.toHaveBeenCalled();
    expect(repo.markFailed).not.toHaveBeenCalled();
  });

  it('disabled mode no-ops', async () => {
    const { svc, repo, sender } = reverse([], null);
    await svc.runReverse();
    expect(sender.calls).toEqual([]);
    expect(repo.startRun).not.toHaveBeenCalled();
  });

  it('a Sender failure marks the run failed and is not thrown out of the cron', async () => {
    const sender = fakeSender({
      respond: () => ({ status: 500, body: { message: 'x' } }),
    });
    const repo = fakeRepo([]);
    const svc = new MarketingReverseService(sender.client, repo);
    await expect(svc.runReverse()).resolves.toBeUndefined();
    expect(repo.finishRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'failed' }),
    );
  });
});

describe('MarketingSyncProcessor', () => {
  it('runs on the MARKETING_SYNC queue with a 50 per 60 s limiter', () => {
    expect(
      Reflect.getMetadata(PROCESSOR_METADATA, MarketingSyncProcessor),
    ).toMatchObject({
      name: QUEUES.MARKETING_SYNC,
    });
    expect(
      Reflect.getMetadata(WORKER_METADATA, MarketingSyncProcessor),
    ).toMatchObject({
      concurrency: 1,
      limiter: { max: 50, duration: 60_000 },
    });
  });

  it('hands the job user to the sync service', async () => {
    const sync = { syncUser: jest.fn(async () => 'upserted') };
    const p = new MarketingSyncProcessor(sync as never);
    await expect(p.process({ data: { userId: A } } as never)).resolves.toBe(
      'upserted',
    );
    expect(sync.syncUser).toHaveBeenCalledWith(A);
  });
});

describe('MarketingSyncScheduler', () => {
  it('declares named crons (so the cron single-run lock wraps them)', () => {
    const push = Reflect.getMetadata(
      'SCHEDULE_CRON_OPTIONS',
      Reflect.get(MarketingSyncScheduler.prototype, 'push') as object,
    );
    const rev = Reflect.getMetadata(
      'SCHEDULE_CRON_OPTIONS',
      Reflect.get(MarketingSyncScheduler.prototype, 'reverse') as object,
    );
    expect(push).toMatchObject({
      cronTime: '*/5 * * * *',
      name: 'marketingSyncPush',
    });
    expect(rev).toMatchObject({ name: 'marketingSyncReverse' });
  });
});
