import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { WhatsAppIngestProcessor } from './whatsapp-ingest.processor';
import type { WhatsAppIngestService } from '../services/whatsapp-ingest.service';

// The service is a mock; no database, no network. Both fetches are stubbed so
// a stray call fails loudly, and the last case proves neither was reached.
jest.mock('../services/whatsapp-ingest.service', () => ({
  WhatsAppIngestService: class {},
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

describe('WhatsAppIngestProcessor', () => {
  let ingest: { ingest: jest.Mock };
  let processor: WhatsAppIngestProcessor;

  beforeEach(() => {
    ingest = { ingest: jest.fn().mockResolvedValue(undefined) };
    processor = new WhatsAppIngestProcessor(
      ingest as unknown as WhatsAppIngestService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('whatsapp-ingest hands its payload to the ingest', async () => {
    const payload = { object: 'whatsapp_business_account', entry: [] };
    await expect(
      processor.process(job('whatsapp-ingest', payload)),
    ).resolves.toEqual({ ok: true });
    expect(ingest.ingest).toHaveBeenCalledTimes(1);
    expect(ingest.ingest).toHaveBeenCalledWith(payload);
  });

  it('an unknown job name warns, completes and calls nothing', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await expect(processor.process(job('nope', {}))).resolves.toEqual({
      ok: true,
    });
    expect(ingest.ingest).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('nope'));
  });

  it('never reaches the network', async () => {
    await processor.process(job('whatsapp-ingest', {}));
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
