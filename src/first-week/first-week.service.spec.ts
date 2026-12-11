/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { FirstWeekService } from './first-week.service';

const WS = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-10-14T10:00:00Z');
const FUTURE = '2026-10-16T04:00:00.000Z';
const PAST = '2026-10-13T04:00:00.000Z';

const post = (id: string, over: any = {}) => ({
  id,
  status: 'draft',
  content: `caption ${id}`,
  mediaItems: [{ url: 'https://img/x.jpg', type: 'image' }],
  targets: [{ channelId: '7', platform: 'facebook' }],
  scheduledAt: null,
  metadata: { source: 'first_week', firstWeekSlot: 0, suggestedAt: FUTURE },
  ...over,
});

const profile = (over: any = {}) => ({
  workspaceId: WS,
  sells: 'Coffee',
  voice: ['Warm'],
  audience: 'Everyone',
  source: 'posts',
  sourceChannelId: 7,
  sourcePlatform: 'instagram',
  postsRead: 10,
  status: 'ready',
  draftedCount: 5,
  weekStartsOn: '2026-10-15',
  weekEndsAt: new Date('2026-10-19T04:00:00Z'),
  error: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

function make(over: { profile?: any; rows?: any[] } = {}) {
  const state = {
    profile: over.profile === undefined ? profile() : over.profile,
    rows: over.rows ?? [],
  };
  const repo = {
    getProfile: jest.fn(async () => state.profile),
    getWorkspace: jest.fn(async () => ({
      id: WS,
      timezone: 'Asia/Karachi',
      ownerId: 'owner',
      logo: null,
    })),
    countPublishingChannels: jest.fn(async () => 2),
    listFirstWeekDrafts: jest.fn(async () => state.rows),
    insertProfileIfAbsent: jest.fn(async () => true),
    saveDescribedBrand: jest.fn(async () => undefined),
    updateBrand: jest.fn(async () => undefined),
    setStatus: jest.fn(
      async (_w: string, status: string, error: string | null = null) => {
        state.profile = { ...state.profile, status, error };
      },
    ),
  };
  const queue = { enqueue: jest.fn(async () => undefined) };
  const drafts = {
    findById: jest.fn(async (_w: string, id: string) => ({
      id,
      base: {
        text: `caption ${id}`,
        mediaItems: [],
        hashtags: [],
        mentions: [],
      },
      perPlatform: {},
      channels: [
        {
          channelId: '7',
          platform: 'facebook',
          publishStatus: 'queued',
          retryCount: 0,
        },
      ],
    })),
  };
  const scheduling = {
    schedule: jest.fn(async (_w: string, _u: string, dto: any) => ({
      postId: dto.draftId,
      scheduledAt: dto.scheduledAt,
      status: 'scheduled',
    })),
    cancel: jest.fn(async () => ({ success: true })),
  };
  const tokens = {
    getWorkspaceAiUsage: jest.fn(async () => ({
      resetsAt: new Date('2026-11-01T00:00:00Z'),
    })),
  };
  const brandVoice = {
    promptFor: jest.fn(async () => ''),
    seedFromBrand: jest.fn<Promise<void>, [string, unknown, unknown]>(
      async () => undefined,
    ),
  };
  const svc = new FirstWeekService(
    repo as any,
    queue as any,
    drafts as any,
    scheduling as any,
    tokens as any,
    brandVoice as any,
  );
  return { svc, repo, queue, drafts, scheduling, state, brandVoice };
}

describe('FirstWeekService.getState', () => {
  it('returns the profile, drafts ordered by slot, and the workspace context', async () => {
    const { svc } = make({
      rows: [
        post('b', {
          metadata: {
            source: 'first_week',
            firstWeekSlot: 1,
            suggestedAt: FUTURE,
          },
        }),
        post('a', {
          metadata: {
            source: 'first_week',
            firstWeekSlot: 0,
            suggestedAt: FUTURE,
          },
        }),
      ],
    });
    const s = await svc.getState(WS, NOW);
    expect(s.profile?.status).toBe('ready');
    expect(s.drafts.map((d) => d.id)).toEqual(['a', 'b']);
    expect(s.hasChannels).toBe(true);
    expect(s.timezone).toBe('Asia/Karachi');
    expect(s.tokensResetAt).toBe('2026-11-01T00:00:00.000Z');
  });

  it('reports UTC instead of an invalid stored timezone', async () => {
    const { svc, repo } = make();
    repo.getWorkspace.mockResolvedValueOnce({
      id: WS,
      timezone: 'Not/AZone',
      ownerId: 'owner',
      logo: null,
    });
    expect((await svc.getState(WS, NOW)).timezone).toBe('UTC');
  });

  it('is profile: null with no drafts for a workspace that never started one', async () => {
    const { svc, repo } = make({ profile: null });
    repo.countPublishingChannels.mockResolvedValue(0);
    const s = await svc.getState(WS, NOW);
    expect(s.profile).toBeNull();
    expect(s.drafts).toEqual([]);
    expect(s.hasChannels).toBe(false);
  });

  it('drops rows that carry no usable slot instead of failing the whole response', async () => {
    const { svc } = make({
      rows: [post('ok'), post('bad', { metadata: { source: 'first_week' } })],
    });
    expect((await svc.getState(WS, NOW)).drafts.map((d) => d.id)).toEqual([
      'ok',
    ]);
  });

  it.each(['reading', 'drafting'])(
    'reports a stale %s run as failed/stalled without writing',
    async (status) => {
      const { svc, repo } = make({
        profile: profile({
          status,
          updatedAt: new Date(NOW.getTime() - 10 * 60 * 1000 - 1),
        }),
      });
      const s = await svc.getState(WS, NOW);
      expect(s.profile?.status).toBe('failed');
      expect(s.profile?.error).toBe('stalled');
      expect(repo.setStatus).not.toHaveBeenCalled();
    },
  );

  it.each(['reading', 'drafting'])(
    'leaves a fresh %s run as it is',
    async (status) => {
      const { svc } = make({
        profile: profile({
          status,
          updatedAt: new Date(NOW.getTime() - 60 * 1000),
        }),
      });
      expect((await svc.getState(WS, NOW)).profile?.status).toBe(status);
    },
  );

  it('does not rewrite an old ready profile', async () => {
    const { svc } = make({
      profile: profile({
        status: 'ready',
        updatedAt: new Date(NOW.getTime() - 86_400_000),
      }),
    });
    expect((await svc.getState(WS, NOW)).profile?.status).toBe('ready');
  });

  it('404s for a workspace that does not exist', async () => {
    const { svc, repo } = make();
    repo.getWorkspace.mockResolvedValue(null as any);
    await expect(svc.getState(WS, NOW)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('FirstWeekService.saveBrand', () => {
  const dto = {
    sells: '  Bikes ',
    voice: [' Bold ', 'bold'],
    audience: ' Commuters ',
  };
  const clean = { sells: 'Bikes', voice: ['Bold'], audience: 'Commuters' };

  it('creates a described profile and starts a described run when none exists', async () => {
    const { svc, repo, queue } = make({ profile: null });
    repo.getProfile
      .mockResolvedValueOnce(null as any)
      .mockResolvedValue(profile({ source: 'described', status: 'drafting' }));
    await svc.saveBrand(WS, 'u1', dto);
    expect(repo.insertProfileIfAbsent).toHaveBeenCalledWith(WS, {
      source: 'described',
      status: 'drafting',
      brand: clean,
    });
    expect(queue.enqueue).toHaveBeenCalledWith({
      workspaceId: WS,
      mode: 'described',
      userId: 'u1',
    });
  });

  it('Describe seeds the brand voice with no source platform', async () => {
    const { svc, repo, brandVoice } = make({ profile: null });
    repo.getProfile
      .mockResolvedValueOnce(null as any)
      .mockResolvedValue(profile({ source: 'described', status: 'drafting' }));
    await svc.saveBrand(WS, 'u1', dto);
    expect(brandVoice.seedFromBrand).toHaveBeenCalledTimes(1);
    expect(brandVoice.seedFromBrand).toHaveBeenCalledWith(WS, clean, {
      sourcePlatform: null,
    });
  });

  it('an Edit of an Instagram-learned brand keeps its source platform', async () => {
    const { svc, brandVoice } = make();
    await svc.saveBrand(WS, 'u1', dto);
    expect(brandVoice.seedFromBrand).toHaveBeenCalledWith(WS, clean, {
      sourcePlatform: 'instagram',
    });
  });

  it('an Edit of a Threads-learned brand passes threads, so nothing is seeded', async () => {
    const { svc, brandVoice } = make({
      profile: profile({ source: 'posts', sourcePlatform: 'threads' }),
    });
    await svc.saveBrand(WS, 'u1', dto);
    expect(brandVoice.seedFromBrand).toHaveBeenCalledWith(WS, clean, {
      sourcePlatform: 'threads',
    });
  });

  it('describing a never-learned brand seeds with no platform, even from a posts profile', async () => {
    const { svc, repo, brandVoice } = make({
      profile: profile({
        sells: null,
        voice: [],
        audience: null,
        status: 'needs_description',
        sourcePlatform: null,
      }),
    });
    repo.saveDescribedBrand.mockImplementation(async () => {
      repo.getProfile.mockResolvedValue(
        profile({ source: 'described', sourcePlatform: null }),
      );
    });
    await svc.saveBrand(WS, 'u1', dto);
    expect(brandVoice.seedFromBrand).toHaveBeenCalledWith(WS, clean, {
      sourcePlatform: null,
    });
  });

  it('seeds the brand voice before a Describe enqueues the first-week run', async () => {
    const { svc, repo, queue, brandVoice } = make({ profile: null });
    repo.getProfile
      .mockResolvedValueOnce(null as any)
      .mockResolvedValue(profile({ source: 'described', status: 'drafting' }));
    await svc.saveBrand(WS, 'u1', dto);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(brandVoice.seedFromBrand.mock.invocationCallOrder[0]).toBeLessThan(
      queue.enqueue.mock.invocationCallOrder[0],
    );
    // ...and after the brand itself was written.
    expect(repo.insertProfileIfAbsent.mock.invocationCallOrder[0]).toBeLessThan(
      brandVoice.seedFromBrand.mock.invocationCallOrder[0],
    );
  });

  it.each([
    [
      'a never-learned brand (described re-run)',
      { sells: null, voice: [], audience: null, status: 'needs_description' },
      { sourcePlatform: null },
      'saveDescribedBrand',
    ],
    [
      'a learned brand that failed (re-run keeps its platform)',
      { status: 'failed' },
      { sourcePlatform: 'instagram' },
      'updateBrand',
    ],
  ] as const)(
    'seeds before the re-run is enqueued for %s',
    async (_name, over, seedOpts, write) => {
      const { svc, repo, queue, brandVoice } = make({
        profile: profile(over),
      });
      await svc.saveBrand(WS, 'u1', dto);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      expect(brandVoice.seedFromBrand).toHaveBeenCalledTimes(1);
      expect(brandVoice.seedFromBrand).toHaveBeenCalledWith(
        WS,
        clean,
        seedOpts,
      );
      expect(repo[write].mock.invocationCallOrder[0]).toBeLessThan(
        brandVoice.seedFromBrand.mock.invocationCallOrder[0],
      );
      expect(brandVoice.seedFromBrand.mock.invocationCallOrder[0]).toBeLessThan(
        queue.enqueue.mock.invocationCallOrder[0],
      );
    },
  );

  it('still answers the stored profile after seeding', async () => {
    const { svc, repo } = make({ profile: null });
    repo.getProfile
      .mockResolvedValueOnce(null as any)
      .mockResolvedValue(
        profile({ source: 'described', status: 'drafting', sells: 'Bikes' }),
      );
    const view = await svc.saveBrand(WS, 'u1', dto);
    expect(view).toMatchObject({ status: 'drafting', sells: 'Bikes' });
  });

  it('does not seed an Edit of a learned brand whose platform is unknown (fail closed)', async () => {
    const { svc, repo, brandVoice } = make({
      profile: profile({ source: 'posts', sourcePlatform: null }),
    });
    await svc.saveBrand(WS, 'u1', dto);
    expect(repo.updateBrand).toHaveBeenCalledWith(WS, clean);
    expect(brandVoice.seedFromBrand).not.toHaveBeenCalled();
  });

  it('does not seed a failed learned brand whose platform is unknown, but still re-runs it', async () => {
    const { svc, queue, brandVoice } = make({
      profile: profile({
        source: 'posts',
        sourcePlatform: null,
        status: 'failed',
      }),
    });
    await svc.saveBrand(WS, 'u1', dto);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(brandVoice.seedFromBrand).not.toHaveBeenCalled();
  });

  it('after losing the insert race to a posts profile not yet learned, does not seed', async () => {
    const { svc, repo, brandVoice } = make({ profile: null });
    repo.insertProfileIfAbsent.mockResolvedValue(false);
    repo.getProfile
      .mockResolvedValueOnce(null as any)
      .mockResolvedValue(
        profile({ source: 'posts', sourcePlatform: null, status: 'reading' }),
      );
    await svc.saveBrand(WS, 'u1', dto);
    expect(repo.updateBrand).toHaveBeenCalledWith(WS, clean);
    expect(brandVoice.seedFromBrand).not.toHaveBeenCalled();
  });

  it('falls through to an update when it lost the insert race', async () => {
    const { svc, repo, queue, brandVoice } = make({ profile: null });
    repo.insertProfileIfAbsent.mockResolvedValue(false);
    repo.getProfile
      .mockResolvedValueOnce(null as any)
      .mockResolvedValue(profile());
    await svc.saveBrand(WS, 'u1', dto);
    expect(repo.updateBrand).toHaveBeenCalledWith(WS, clean);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(brandVoice.seedFromBrand).toHaveBeenCalledWith(WS, clean, {
      sourcePlatform: 'instagram',
    });
  });

  it('updates a learned brand without redrafting', async () => {
    const { svc, repo, queue } = make();
    await svc.saveBrand(WS, 'u1', dto);
    expect(repo.updateBrand).toHaveBeenCalledWith(WS, clean);
    expect(repo.saveDescribedBrand).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it.each(['needs_description', 'failed', 'no_tokens'])(
    'describes a never-learned brand from %s and starts a described run',
    async (status) => {
      const { svc, repo, queue } = make({
        profile: profile({ sells: null, voice: [], audience: null, status }),
      });
      await svc.saveBrand(WS, 'u1', dto);
      expect(repo.saveDescribedBrand).toHaveBeenCalledWith(WS, clean);
      expect(queue.enqueue).toHaveBeenCalledWith({
        workspaceId: WS,
        mode: 'described',
        userId: 'u1',
      });
    },
  );

  const stale = new Date(NOW.getTime() - 10 * 60 * 1000 - 1);

  it('saves the brand and enqueues from a stale reading profile with no brand', async () => {
    const { svc, repo, queue } = make({
      profile: profile({
        sells: null,
        voice: [],
        audience: null,
        status: 'reading',
        updatedAt: stale,
      }),
    });
    await svc.saveBrand(WS, 'u1', dto, NOW);
    expect(repo.saveDescribedBrand).toHaveBeenCalledWith(WS, clean);
    expect(queue.enqueue).toHaveBeenCalledWith({
      workspaceId: WS,
      mode: 'described',
      userId: 'u1',
    });
  });

  it('re-enqueues (not just touches) a stale drafting profile with a brand', async () => {
    const { svc, repo, queue } = make({
      profile: profile({ status: 'drafting', updatedAt: stale }),
    });
    await svc.saveBrand(WS, 'u1', dto, NOW);
    expect(repo.updateBrand).toHaveBeenCalledWith(WS, clean);
    expect(repo.setStatus).toHaveBeenCalledWith(WS, 'drafting', null);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each(['failed', 'no_tokens'])(
    're-enqueues from %s when a brand already exists',
    async (status) => {
      const { svc, repo, queue } = make({ profile: profile({ status }) });
      await svc.saveBrand(WS, 'u1', dto);
      expect(repo.updateBrand).toHaveBeenCalledWith(WS, clean);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it('only updates the brand while a run is fresh drafting', async () => {
    const { svc, repo, queue } = make({
      profile: profile({ status: 'drafting', updatedAt: NOW }),
    });
    await svc.saveBrand(WS, 'u1', dto, NOW);
    expect(repo.updateBrand).toHaveBeenCalledWith(WS, clean);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('409s while Maestro is still reading the posts', async () => {
    const { svc, queue } = make({
      profile: profile({
        sells: null,
        voice: [],
        audience: null,
        status: 'reading',
      }),
    });
    await expect(svc.saveBrand(WS, 'u1', dto)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('400s a brand that is empty after trimming', async () => {
    const { svc } = make();
    await expect(
      svc.saveBrand(WS, 'u1', { sells: '   ', voice: ['x'], audience: 'y' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('marks the profile failed (not stuck drafting) when the enqueue fails', async () => {
    const { svc, repo, queue } = make({
      profile: profile({
        sells: null,
        voice: [],
        audience: null,
        status: 'needs_description',
      }),
    });
    queue.enqueue.mockRejectedValue(new Error('redis down'));
    await expect(svc.saveBrand(WS, 'u1', dto)).rejects.toThrow('redis down');
    expect(repo.setStatus).toHaveBeenCalledWith(
      WS,
      'failed',
      'Could not start: redis down',
    );
  });
});

describe('FirstWeekService.retry', () => {
  it('404s with no profile', async () => {
    const { svc } = make({ profile: null });
    await expect(svc.retry(WS, 'u1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each(['reading', 'drafting', 'ready'])('409s from %s', async (status) => {
    const { svc, queue } = make({
      profile: profile({ status, updatedAt: NOW }),
    });
    await expect(svc.retry(WS, 'u1', NOW)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it.each(['failed', 'needs_description', 'no_tokens'])(
    're-enqueues from %s in the profile mode',
    async (status) => {
      const { svc, queue, repo } = make({
        profile: profile({ status, source: 'described' }),
      });
      await svc.retry(WS, 'u1');
      expect(queue.enqueue).toHaveBeenCalledWith({
        workspaceId: WS,
        mode: 'described',
        userId: 'u1',
      });
      expect(repo.setStatus).toHaveBeenCalledWith(WS, 'drafting', null);
    },
  );

  it.each(['reading', 'drafting'])(
    're-enqueues from a stale %s run',
    async (status) => {
      const stale = new Date(NOW.getTime() - 10 * 60 * 1000 - 1);
      const { svc, queue, repo } = make({
        profile: profile({ status, source: 'described', updatedAt: stale }),
      });
      await svc.retry(WS, 'u1', NOW);
      expect(repo.setStatus).toHaveBeenCalledWith(WS, 'drafting', null);
      expect(queue.enqueue).toHaveBeenCalledWith({
        workspaceId: WS,
        mode: 'described',
        userId: 'u1',
      });
    },
  );

  it('goes back to reading when the posts brand was never learned', async () => {
    const { svc, repo, queue } = make({
      profile: profile({
        status: 'needs_description',
        source: 'posts',
        sells: null,
        voice: [],
        audience: null,
      }),
    });
    await svc.retry(WS, 'u1');
    expect(repo.setStatus).toHaveBeenCalledWith(WS, 'reading', null);
    expect(queue.enqueue).toHaveBeenCalledWith({
      workspaceId: WS,
      mode: 'posts',
      userId: 'u1',
    });
  });

  it('resumes drafting (no re-learning) when the posts brand is already stored', async () => {
    const { svc, repo } = make({
      profile: profile({ status: 'failed', source: 'posts' }),
    });
    await svc.retry(WS, 'u1');
    expect(repo.setStatus).toHaveBeenCalledWith(WS, 'drafting', null);
  });

  it('marks failed again if the enqueue throws', async () => {
    const { svc, repo, queue } = make({
      profile: profile({ status: 'failed' }),
    });
    queue.enqueue.mockRejectedValue(new Error('redis down'));
    await expect(svc.retry(WS, 'u1')).rejects.toThrow('redis down');
    expect(repo.setStatus).toHaveBeenLastCalledWith(
      WS,
      'failed',
      'Could not start: redis down',
    );
  });
});

describe('FirstWeekService.schedule', () => {
  it('schedules each draft at its own suggestedAt through the composer path', async () => {
    const { svc, scheduling, drafts } = make({
      rows: [
        post('a'),
        post('b', {
          metadata: {
            source: 'first_week',
            firstWeekSlot: 1,
            suggestedAt: '2026-10-17T13:00:00.000Z',
          },
        }),
      ],
    });
    const res = await svc.schedule(WS, 'u1', ['a', 'b'], NOW);
    expect(res).toEqual({ scheduled: ['a', 'b'], skipped: [] });
    expect(scheduling.schedule).toHaveBeenNthCalledWith(
      1,
      WS,
      'u1',
      expect.objectContaining({
        draftId: 'a',
        scheduledAt: FUTURE,
        channels: [
          {
            channelId: '7',
            platform: 'facebook',
            publishStatus: 'queued',
            retryCount: 0,
          },
        ],
        base: expect.objectContaining({ text: 'caption a' }),
      }),
    );
    expect(scheduling.schedule.mock.calls[1][2].scheduledAt).toBe(
      '2026-10-17T13:00:00.000Z',
    );
    expect(drafts.findById).toHaveBeenCalledWith(WS, 'a');
  });

  it('skips with the right reason and keeps going', async () => {
    const { svc, scheduling } = make({
      rows: [
        post('ok'),
        post('none', { targets: [] }),
        post('img', {
          mediaItems: [],
          targets: [{ channelId: '1', platform: 'instagram' }],
        }),
        post('late', {
          metadata: {
            source: 'first_week',
            firstWeekSlot: 2,
            suggestedAt: PAST,
          },
        }),
        post('done', { status: 'scheduled' }),
      ],
    });
    const res = await svc.schedule(
      WS,
      'u1',
      ['none', 'img', 'late', 'done', 'ok'],
      NOW,
    );
    expect(res.scheduled).toEqual(['ok']);
    expect(res.skipped).toEqual([
      { id: 'none', reason: 'no_targets' },
      { id: 'img', reason: 'needs_image' },
      { id: 'late', reason: 'past' },
      { id: 'done', reason: 'already_scheduled' },
    ]);
    expect(scheduling.schedule).toHaveBeenCalledTimes(1);
  });

  it("never touches an id that is not one of this workspace's first-week posts", async () => {
    const { svc, scheduling, drafts } = make({ rows: [post('mine')] });
    const res = await svc.schedule(
      WS,
      'u1',
      ['someone-elses-post', 'mine'],
      NOW,
    );
    expect(res.skipped).toEqual([
      { id: 'someone-elses-post', reason: 'not_found' },
    ]);
    expect(res.scheduled).toEqual(['mine']);
    expect(scheduling.schedule).toHaveBeenCalledTimes(1);
    expect(drafts.findById).not.toHaveBeenCalledWith(WS, 'someone-elses-post');
  });

  it('processes a repeated id once', async () => {
    const { svc, scheduling } = make({ rows: [post('a')] });
    const res = await svc.schedule(WS, 'u1', ['a', 'a', 'a'], NOW);
    expect(res.scheduled).toEqual(['a']);
    expect(scheduling.schedule).toHaveBeenCalledTimes(1);
  });

  it('reports queue_full when the channel queue ceiling refuses, and continues', async () => {
    const { svc, scheduling } = make({ rows: [post('a'), post('b')] });
    scheduling.schedule.mockRejectedValueOnce(
      new ForbiddenException('Scheduling queue full for channel 7'),
    );
    const res = await svc.schedule(WS, 'u1', ['a', 'b'], NOW);
    expect(res.skipped).toEqual([{ id: 'a', reason: 'queue_full' }]);
    expect(res.scheduled).toEqual(['b']);
  });

  it('reports past when the composer refuses a slot that slipped under 5 seconds', async () => {
    const { svc, scheduling } = make({ rows: [post('a')] });
    scheduling.schedule.mockRejectedValueOnce(
      new BadRequestException(
        'scheduledAt must be at least 5 seconds in the future',
      ),
    );
    const res = await svc.schedule(WS, 'u1', ['a'], NOW);
    expect(res.skipped).toEqual([{ id: 'a', reason: 'past' }]);
  });

  it('reports error for anything unexpected, and continues', async () => {
    const { svc, scheduling } = make({ rows: [post('a'), post('b')] });
    scheduling.schedule.mockRejectedValueOnce(new Error('db down'));
    const res = await svc.schedule(WS, 'u1', ['a', 'b'], NOW);
    expect(res.skipped).toEqual([{ id: 'a', reason: 'error' }]);
    expect(res.scheduled).toEqual(['b']);
  });
});

describe('FirstWeekService.unschedule', () => {
  it('cancels only first-week posts that are still scheduled, as the caller', async () => {
    const { svc, scheduling } = make({
      rows: [
        post('s', { status: 'scheduled' }),
        post('d', { status: 'draft' }),
        post('p', { status: 'published' }),
      ],
    });
    const res = await svc.unschedule(
      WS,
      'u1',
      ['s', 'd', 'p', 'unknown', 's'],
      'MEMBER',
    );
    expect(res).toEqual({ unscheduled: ['s'], skipped: [] });
    expect(scheduling.cancel).toHaveBeenCalledTimes(1);
    // The caller and their role reach cancel, which gates someone else's post.
    expect(scheduling.cancel).toHaveBeenCalledWith(WS, 's', 'u1', 'MEMBER');
  });

  it("reports someone else's post as skipped (not_your_post) and carries on", async () => {
    const { svc, scheduling } = make({
      rows: [
        post('mine', { status: 'scheduled' }),
        post('theirs', { status: 'scheduled' }),
      ],
    });
    scheduling.cancel.mockImplementation(
      async (_w: string, id: string): Promise<{ success: true }> => {
        if (id === 'theirs') {
          throw new ForbiddenException({
            statusCode: 403,
            error: 'Forbidden',
            code: 'NOT_YOUR_POST',
            message:
              'Only an admin or the owner can move a post someone else made back to drafts.',
          });
        }
        return { success: true };
      },
    );
    const res = await svc.unschedule(WS, 'u1', ['theirs', 'mine'], 'MEMBER');
    expect(res).toEqual({
      unscheduled: ['mine'],
      skipped: [{ id: 'theirs', reason: 'not_your_post' }],
    });
  });

  it('any other failure still fails the request', async () => {
    const { svc, scheduling } = make({
      rows: [post('s', { status: 'scheduled' })],
    });
    scheduling.cancel.mockRejectedValue(new Error('redis down'));
    await expect(svc.unschedule(WS, 'u1', ['s'], 'MEMBER')).rejects.toThrow(
      'redis down',
    );
  });
});
