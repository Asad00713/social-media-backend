/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await -- test doubles are loosely typed */

import {
  ThreadsService,
  THREADS_IMAGE_WAIT,
  THREADS_PUBLISH_RETRY_DELAY_MS,
  THREADS_VIDEO_WAIT,
} from './threads.service';

/**
 * A container is published only once Threads says it is FINISHED.
 *
 * Meta, posts guide step 2: "Wait about 30 seconds before publishing a
 * Threads media container to give Threads enough time to fully process the
 * upload." The statuses (troubleshooting page): IN_PROGRESS, FINISHED,
 * ERROR, EXPIRED, PUBLISHED, read with GET /{container-id}?fields=status.
 *
 * Production 2026-12-14: an image post was published the instant its
 * container was created, and Threads answered "The requested resource does
 * not exist" while Instagram and Facebook in the same post went out.
 */

interface Reply {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

/** A status entry: the status alone, or the whole reply. */
type StatusEntry = string | Reply;

const ok = (body: Record<string, unknown>): Reply => ({
  ok: true,
  status: 200,
  body,
});
const metaError = (message: string, code = 24): Reply => ({
  ok: false,
  status: 400,
  body: { error: { message, code } },
});
const NOT_THERE = 'The requested resource does not exist';

describe('ThreadsService — waits for the container before publishing', () => {
  let service: ThreadsService;
  let fetchMock: jest.Mock;
  /** Every call and every wait, in the order they happened. */
  let log: string[];
  let sleeps: number[];
  const realFetch = global.fetch;

  /**
   * A fake Threads API. Item containers are c1, c2...; the carousel parent
   * is `carousel`. Each container answers its status entries in turn, the
   * last one forever after (default FINISHED). Publishes answer `publish`
   * in turn, then succeed.
   */
  function installApi(
    opts: {
      status?: Record<string, StatusEntry[]>;
      publish?: Reply[];
    } = {},
  ) {
    let created = 0;
    const publishReplies = [...(opts.publish ?? [])];
    const statusQueues = Object.fromEntries(
      Object.entries(opts.status ?? {}).map(([k, v]) => [k, [...v]]),
    );
    fetchMock = jest.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      let reply: Reply;
      if (method === 'POST' && url.pathname.endsWith('/threads_publish')) {
        const body = JSON.parse(init!.body as string);
        log.push(`publish:${body.creation_id}`);
        reply = publishReplies.shift() ?? ok({ id: 'post-1' });
      } else if (method === 'POST' && url.pathname.endsWith('/threads')) {
        const body = JSON.parse(init!.body as string);
        const id =
          body.media_type === 'CAROUSEL' ? 'carousel' : `c${++created}`;
        log.push(`create:${id}`);
        reply = ok({ id });
      } else {
        const id = url.pathname.split('/').pop()!;
        log.push(`fields:${url.searchParams.get('fields')}`);
        const queue = statusQueues[id] ?? ['FINISHED'];
        const entry = queue.length > 1 ? queue.shift()! : queue[0];
        reply = typeof entry === 'string' ? ok({ id, status: entry }) : entry;
        log.push(
          `status:${id}:${typeof entry === 'string' ? entry : ((reply.body.status as string | undefined) ?? 'error')}`,
        );
      }
      return {
        ok: reply.ok,
        status: reply.status,
        json: async () => reply.body,
        text: async () => JSON.stringify(reply.body),
      };
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  }

  /** Runs the waits instantly, but records them in the log. */
  function stubSleep() {
    jest
      .spyOn(
        service as unknown as { sleep: (ms: number) => Promise<void> },
        'sleep',
      )
      .mockImplementation(async (ms: number) => {
        sleeps.push(ms);
        log.push(`sleep:${ms}`);
      });
  }

  /** The log without the `fields:` lines. */
  const events = () => log.filter((l) => !l.startsWith('fields:'));
  const publishes = () => log.filter((l) => l.startsWith('publish:'));
  const at = (entry: string) => {
    const i = log.indexOf(entry);
    if (i < 0) throw new Error(`"${entry}" never happened: ${log.join(' ')}`);
    return i;
  };

  beforeEach(() => {
    service = new ThreadsService();
    log = [];
    sleeps = [];
  });

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const publishImage = () =>
    service.createImageThread('token', 'user', 'https://cdn.test/a.jpg', 'hi');

  describe('an image', () => {
    it('publishes only after the container is FINISHED, never before', async () => {
      stubSleep();
      installApi({
        status: { c1: ['IN_PROGRESS', 'IN_PROGRESS', 'FINISHED'] },
      });

      await expect(publishImage()).resolves.toEqual({ postId: 'post-1' });

      expect(events()).toEqual([
        'create:c1',
        `sleep:${THREADS_IMAGE_WAIT.initialDelayMs}`,
        'status:c1:IN_PROGRESS',
        `sleep:${THREADS_IMAGE_WAIT.intervalMs}`,
        'status:c1:IN_PROGRESS',
        `sleep:${THREADS_IMAGE_WAIT.intervalMs}`,
        'status:c1:FINISHED',
        'publish:c1',
      ]);
    });

    it('asks for the status and the error message', async () => {
      stubSleep();
      installApi();

      await publishImage();

      expect(log).toContain('fields:status,error_message');
    });

    it('fails on ERROR with Threads’ own reason, and never publishes', async () => {
      stubSleep();
      installApi({
        status: {
          c1: [
            'IN_PROGRESS',
            ok({ status: 'ERROR', error_message: 'UNKNOWN' }),
          ],
        },
      });

      await expect(publishImage()).rejects.toThrow(
        /Threads could not process the media.*UNKNOWN/,
      );
      expect(publishes()).toEqual([]);
    });

    it('fails on EXPIRED, and never publishes', async () => {
      stubSleep();
      installApi({ status: { c1: ['EXPIRED'] } });

      await expect(publishImage()).rejects.toThrow(/expired/i);
      expect(publishes()).toEqual([]);
    });

    it('gives up at the cap with a clear message, and never publishes', async () => {
      stubSleep();
      installApi({ status: { c1: ['IN_PROGRESS'] } });

      const failure = await publishImage().catch((e: Error) => e);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/still processing/i);
      expect((failure as Error).message).not.toMatch(/does not exist/i);
      expect(publishes()).toEqual([]);
      // The waits add up to the cap: not cut short, not past it.
      const waited = sleeps.reduce((a, b) => a + b, 0);
      expect(waited).toBeLessThanOrEqual(THREADS_IMAGE_WAIT.capMs);
      expect(waited).toBeGreaterThan(
        THREADS_IMAGE_WAIT.capMs - THREADS_IMAGE_WAIT.intervalMs,
      );
    });

    it('keeps waiting while the new container is not readable yet', async () => {
      stubSleep();
      installApi({ status: { c1: [metaError(NOT_THERE), 'FINISHED'] } });

      await expect(publishImage()).resolves.toEqual({ postId: 'post-1' });
      expect(at('publish:c1')).toBeGreaterThan(at('status:c1:FINISHED'));
    });

    it('fails at once on a status error that is not about readiness', async () => {
      stubSleep();
      installApi({
        status: { c1: [metaError('Error validating access token', 190)] },
      });

      await expect(publishImage()).rejects.toThrow(
        'Error validating access token',
      );
      expect(publishes()).toEqual([]);
      expect(log.filter((l) => l.startsWith('status:'))).toHaveLength(1);
    });

    it('takes PUBLISHED as done: one publish call, which Meta answers with the existing post', async () => {
      stubSleep();
      installApi({
        status: { c1: ['PUBLISHED'] },
        // Even if it did answer "does not exist", a published container is
        // not retried.
        publish: [ok({ id: 'existing-post' })],
      });

      await expect(publishImage()).resolves.toEqual({
        postId: 'existing-post',
      });
      expect(publishes()).toEqual(['publish:c1']);
    });

    it('runs on real timers too: nothing is published before the first check', async () => {
      jest.useFakeTimers();
      installApi();

      const pending = publishImage();
      await jest.advanceTimersByTimeAsync(
        THREADS_IMAGE_WAIT.initialDelayMs - 1,
      );
      expect(publishes()).toEqual([]);

      await jest.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ postId: 'post-1' });
      expect(publishes()).toEqual(['publish:c1']);
    });
  });

  describe('a carousel', () => {
    const publishCarousel = (
      types: Array<'IMAGE' | 'VIDEO'> = ['IMAGE', 'IMAGE'],
    ) =>
      service.createCarouselThread(
        'token',
        'user',
        types.map((type, i) => ({ type, url: `https://cdn.test/${i}` })),
        'hi',
      );

    it('creates the parent only after every item is FINISHED, and publishes only after the parent is', async () => {
      stubSleep();
      installApi({
        status: {
          c1: ['IN_PROGRESS', 'FINISHED'],
          c2: ['IN_PROGRESS', 'IN_PROGRESS', 'FINISHED'],
          carousel: ['IN_PROGRESS', 'FINISHED'],
        },
      });

      await expect(publishCarousel()).resolves.toEqual({ postId: 'post-1' });

      const parent = at('create:carousel');
      expect(parent).toBeGreaterThan(at('status:c1:FINISHED'));
      expect(parent).toBeGreaterThan(at('status:c2:FINISHED'));
      expect(at('publish:carousel')).toBeGreaterThan(
        at('status:carousel:FINISHED'),
      );
      expect(at('status:carousel:FINISHED')).toBeGreaterThan(parent);
      expect(publishes()).toEqual(['publish:carousel']);
    });

    it('never creates the parent when an item fails', async () => {
      stubSleep();
      installApi({
        status: {
          c2: [
            ok({ status: 'ERROR', error_message: 'FAILED_PROCESSING_VIDEO' }),
          ],
        },
      });

      await expect(publishCarousel(['IMAGE', 'VIDEO'])).rejects.toThrow(
        /FAILED_PROCESSING_VIDEO/,
      );
      expect(log).not.toContain('create:carousel');
      expect(publishes()).toEqual([]);
    });

    it('waits for all the items under one cap, not one cap each', async () => {
      stubSleep();
      installApi({ status: { c1: ['IN_PROGRESS'], c2: ['IN_PROGRESS'] } });

      await expect(publishCarousel()).rejects.toThrow(/still processing/i);
      const waited = sleeps.reduce((a, b) => a + b, 0);
      expect(waited).toBeLessThanOrEqual(THREADS_IMAGE_WAIT.capMs);
      expect(log).not.toContain('create:carousel');
    });

    it('waits on the video schedule when an item is a video', async () => {
      stubSleep();
      installApi();

      await publishCarousel(['IMAGE', 'VIDEO']);

      expect(sleeps[0]).toBe(THREADS_VIDEO_WAIT.initialDelayMs);
    });
  });

  describe('a video', () => {
    it('publishes only after FINISHED, on the video schedule', async () => {
      stubSleep();
      installApi({ status: { c1: ['IN_PROGRESS', 'FINISHED'] } });

      await service.createVideoThread(
        'token',
        'user',
        'https://cdn.test/v.mp4',
      );

      expect(events()).toEqual([
        'create:c1',
        `sleep:${THREADS_VIDEO_WAIT.initialDelayMs}`,
        'status:c1:IN_PROGRESS',
        `sleep:${THREADS_VIDEO_WAIT.intervalMs}`,
        'status:c1:FINISHED',
        'publish:c1',
      ]);
    });

    it('names the reason on ERROR', async () => {
      stubSleep();
      installApi({
        status: {
          c1: [ok({ status: 'ERROR', error_message: 'INVALID_DURATION' })],
        },
      });

      await expect(
        service.createVideoThread('token', 'user', 'https://cdn.test/v.mp4'),
      ).rejects.toThrow(/INVALID_DURATION/);
      expect(publishes()).toEqual([]);
    });
  });

  describe('the publish safety net', () => {
    it('retries once, after a wait, when the publish answers "does not exist"', async () => {
      stubSleep();
      installApi({ publish: [metaError(NOT_THERE)] });

      await expect(publishImage()).resolves.toEqual({ postId: 'post-1' });

      expect(publishes()).toEqual(['publish:c1', 'publish:c1']);
      const first = log.indexOf('publish:c1');
      expect(log.slice(first)).toEqual([
        'publish:c1',
        `sleep:${THREADS_PUBLISH_RETRY_DELAY_MS}`,
        'publish:c1',
      ]);
    });

    it('retries only once, then fails with a clear message', async () => {
      stubSleep();
      installApi({ publish: [metaError(NOT_THERE), metaError(NOT_THERE)] });

      await expect(publishImage()).rejects.toThrow(
        /not ready to publish.*does not exist/i,
      );
      expect(publishes()).toHaveLength(2);
    });

    it('does not retry any other publish error', async () => {
      stubSleep();
      installApi({
        publish: [metaError('Application does not have permission', 10)],
      });

      await expect(publishImage()).rejects.toThrow(
        'Application does not have permission',
      );
      expect(publishes()).toHaveLength(1);
    });
  });

  describe('a text post', () => {
    // Nothing to process: Meta's status codes are about media, and a text
    // container has none. It keeps publishing at once.
    it('publishes straight away, with no status check and no wait', async () => {
      stubSleep();
      installApi();

      await service.createTextThread('token', 'user', 'hi');

      expect(events()).toEqual(['create:c1', 'publish:c1']);
    });
  });
});
