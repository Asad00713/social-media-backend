/* eslint-disable @typescript-eslint/require-await -- stub of an async service method */
import type { Job } from 'bullmq';
import { CoexistenceSyncProcessor } from './coexistence-sync.processor';
import type { CoexistenceSyncService } from './coexistence-sync.service';
import type { CoexistenceSyncJobData } from './coexistence-sync.job';

// The service is a stub: nothing in this spec can reach Meta.
const DATA: CoexistenceSyncJobData = { channelId: 7, workspaceId: 'ws-1' };

function setup() {
  const run = jest.fn(async () => ({
    stateSync: 'requested' as const,
    history: 'requested' as const,
  }));
  const processor = new CoexistenceSyncProcessor({
    run,
  } as unknown as CoexistenceSyncService);
  const job = (attemptsMade: number, attempts?: number) =>
    ({
      data: DATA,
      attemptsMade,
      opts: attempts === undefined ? {} : { attempts },
    }) as unknown as Job<CoexistenceSyncJobData>;
  return { processor, run, job };
}

describe('CoexistenceSyncProcessor', () => {
  it('passes the job data and the result through', async () => {
    const { processor, run, job } = setup();
    await expect(processor.process(job(0, 10))).resolves.toEqual({
      stateSync: 'requested',
      history: 'requested',
    });
    expect(run).toHaveBeenCalledWith(DATA, { isFinalAttempt: false });
  });

  it('is the final attempt on the 10th of 10 (attemptsMade 9)', async () => {
    const { processor, run, job } = setup();
    await processor.process(job(9, 10));
    expect(run).toHaveBeenCalledWith(DATA, { isFinalAttempt: true });
  });

  it('is not final on the 9th of 10', async () => {
    const { processor, run, job } = setup();
    await processor.process(job(8, 10));
    expect(run).toHaveBeenCalledWith(DATA, { isFinalAttempt: false });
  });

  it('treats a job with no attempts option as a single attempt', async () => {
    const { processor, run, job } = setup();
    await processor.process(job(0));
    expect(run).toHaveBeenCalledWith(DATA, { isFinalAttempt: true });
  });
});
