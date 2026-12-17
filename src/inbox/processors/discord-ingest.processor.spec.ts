import {
  classifyDiscordAttachment,
  DiscordIngestProcessor,
} from './discord-ingest.processor';

describe('classifyDiscordAttachment', () => {
  it('maps image content types', () => {
    expect(classifyDiscordAttachment('image/png')).toEqual({
      r2Kind: 'image',
      dmKind: 'image',
    });
  });

  it('maps video content types', () => {
    expect(classifyDiscordAttachment('video/mp4')).toEqual({
      r2Kind: 'video',
      dmKind: 'video',
    });
  });

  it('maps audio to voice', () => {
    expect(classifyDiscordAttachment('audio/ogg')).toEqual({
      r2Kind: 'voice',
      dmKind: 'voice',
    });
  });

  it('falls back to file for unknown / missing content type', () => {
    expect(classifyDiscordAttachment(undefined)).toEqual({
      r2Kind: 'file',
      dmKind: 'file',
    });
    expect(classifyDiscordAttachment('application/pdf')).toEqual({
      r2Kind: 'file',
      dmKind: 'file',
    });
  });
});

describe('DiscordIngestProcessor worker options', () => {
  it('runs up to 5 jobs at once', () => {
    expect(
      Reflect.getMetadata('bullmq:worker_metadata', DiscordIngestProcessor),
    ).toEqual({ concurrency: 5 });
  });
});

describe('DiscordIngestProcessor delete that beats its create', () => {
  const MSG = { id: 'm1', channel_id: 'c1', guild_id: 'g1' };

  const setup = (found: boolean) => {
    const inbox = {
      softDeleteDmByPlatformItemId: jest.fn(() => Promise.resolve(found)),
    };
    const queue = { add: jest.fn(() => Promise.resolve()) };
    const proc = new DiscordIngestProcessor(
      inbox as never,
      {} as never,
      {} as never,
      queue as never,
    );
    jest
      .spyOn(
        proc as unknown as { resolveChannels: () => Promise<unknown> },
        'resolveChannels',
      )
      .mockResolvedValue([{ id: 7, workspaceId: 'w1' }]);
    return { proc, queue };
  };
  const run = (proc: DiscordIngestProcessor, message: object) =>
    proc.process({ data: { type: 'delete', message } } as never);

  it('re-queues a delete that found no message, once, 30s later', async () => {
    const { proc, queue } = setup(false);
    await run(proc, MSG);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'delete',
      { type: 'delete', message: { ...MSG, retried: true } },
      expect.objectContaining({ delay: 30_000 }),
    );
  });

  it('does not re-queue a delete that was already retried', async () => {
    const { proc, queue } = setup(false);
    await run(proc, { ...MSG, retried: true });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('does not re-queue a delete that found its message', async () => {
    const { proc, queue } = setup(true);
    await run(proc, MSG);
    expect(queue.add).not.toHaveBeenCalled();
  });
});
