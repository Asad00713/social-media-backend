import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { getQueueToken } from '@nestjs/bullmq';
import { WhatsAppHistoryProcessor } from './whatsapp-history.processor';
import type { WhatsAppHistoryIngestService } from '../services/whatsapp-history-ingest.service';
import { QUEUES } from '../../queue/queue.module';
import { QUEUE_PURPOSE } from '../../admin/queue-monitor.service';

// The service is a mock; no database, no network. Both fetches are stubbed so
// a stray call fails loudly, and the last case proves neither was reached.
jest.mock('../services/whatsapp-history-ingest.service', () => ({
  WhatsAppHistoryIngestService: class {},
}));
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec')) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

const job = (name: string, payload: unknown) =>
  ({ id: 'job-1', name, data: { payload } }) as unknown as Job<{
    payload: unknown;
  }>;

describe('WhatsAppHistoryProcessor', () => {
  let historyIngest: { ingest: jest.Mock };
  let processor: WhatsAppHistoryProcessor;

  beforeEach(() => {
    historyIngest = { ingest: jest.fn().mockResolvedValue(undefined) };
    processor = new WhatsAppHistoryProcessor(
      historyIngest as unknown as WhatsAppHistoryIngestService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('works its own queue, not the live ingest queue', () => {
    expect(QUEUES.WHATSAPP_HISTORY).toBe('whatsapp-history');
    expect(QUEUES.WHATSAPP_HISTORY).not.toBe(QUEUES.WHATSAPP_INGEST);
    // @nestjs/bullmq keeps the queue name on the class's processor metadata.
    const meta = Reflect.getMetadata(
      'bullmq:processor_metadata',
      WhatsAppHistoryProcessor,
    ) as { name?: string } | undefined;
    expect(meta?.name).toBe(QUEUES.WHATSAPP_HISTORY);
    expect(getQueueToken(QUEUES.WHATSAPP_HISTORY)).not.toBe(
      getQueueToken(QUEUES.WHATSAPP_INGEST),
    );
  });

  it('the queue monitor describes it', () => {
    expect(QUEUE_PURPOSE[QUEUES.WHATSAPP_HISTORY]).toBe(
      'Imports WhatsApp Business app chat history and its media',
    );
  });

  it('whatsapp-history hands its payload to the history ingest', async () => {
    const payload = { object: 'whatsapp_business_account', entry: [] };
    await expect(
      processor.process(job('whatsapp-history', payload)),
    ).resolves.toEqual({ ok: true });
    expect(historyIngest.ingest).toHaveBeenCalledTimes(1);
    expect(historyIngest.ingest).toHaveBeenCalledWith(payload);
  });

  it('a failing history ingest rejects, so the job retries', async () => {
    historyIngest.ingest.mockRejectedValue(new Error('db down'));
    await expect(
      processor.process(job('whatsapp-history', {})),
    ).rejects.toThrow('db down');
  });

  it('an unknown job name warns, completes and calls nothing', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await expect(
      processor.process(job('whatsapp-ingest', {})),
    ).resolves.toEqual({ ok: true });
    expect(historyIngest.ingest).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('whatsapp-ingest'),
    );
  });

  it('never reaches the network', async () => {
    await processor.process(job('whatsapp-history', {}));
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
