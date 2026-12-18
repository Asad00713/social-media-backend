import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { WhatsAppIngestProcessor } from './whatsapp-ingest.processor';
import type { WhatsAppIngestService } from '../services/whatsapp-ingest.service';
import type { WhatsAppEchoIngestService } from '../services/whatsapp-echo-ingest.service';
import type { WhatsAppContactsIngestService } from '../services/whatsapp-contacts-ingest.service';
import type { WhatsAppHistoryIngestService } from '../services/whatsapp-history-ingest.service';
import type { WhatsAppAccountUpdateService } from '../../channels/services/whatsapp-account-update.service';

// The service is a mock; no database, no network. Both fetches are stubbed so
// a stray call fails loudly, and the last case proves neither was reached.
jest.mock('../services/whatsapp-ingest.service', () => ({
  WhatsAppIngestService: class {},
}));
jest.mock('../services/whatsapp-echo-ingest.service', () => ({
  WhatsAppEchoIngestService: class {},
}));
jest.mock('../services/whatsapp-contacts-ingest.service', () => ({
  WhatsAppContactsIngestService: class {},
}));
jest.mock('../services/whatsapp-history-ingest.service', () => ({
  WhatsAppHistoryIngestService: class {},
}));
jest.mock('../../channels/services/whatsapp-account-update.service', () => ({
  WhatsAppAccountUpdateService: class {},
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
  let contactsIngest: { ingest: jest.Mock };
  let echoIngest: { ingest: jest.Mock };
  let historyIngest: { ingest: jest.Mock };
  let accountUpdates: { apply: jest.Mock };
  let processor: WhatsAppIngestProcessor;

  beforeEach(() => {
    ingest = { ingest: jest.fn().mockResolvedValue(undefined) };
    contactsIngest = { ingest: jest.fn().mockResolvedValue(undefined) };
    echoIngest = { ingest: jest.fn().mockResolvedValue(undefined) };
    historyIngest = { ingest: jest.fn().mockResolvedValue(undefined) };
    accountUpdates = { apply: jest.fn().mockResolvedValue(undefined) };
    processor = new WhatsAppIngestProcessor(
      ingest as unknown as WhatsAppIngestService,
      contactsIngest as unknown as WhatsAppContactsIngestService,
      echoIngest as unknown as WhatsAppEchoIngestService,
      historyIngest as unknown as WhatsAppHistoryIngestService,
      accountUpdates as unknown as WhatsAppAccountUpdateService,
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

  it('whatsapp-state-sync hands its payload to the contacts ingest only', async () => {
    const payload = { object: 'whatsapp_business_account', entry: [] };
    await expect(
      processor.process(job('whatsapp-state-sync', payload)),
    ).resolves.toEqual({ ok: true });
    expect(contactsIngest.ingest).toHaveBeenCalledTimes(1);
    expect(contactsIngest.ingest).toHaveBeenCalledWith(payload);
    expect(ingest.ingest).not.toHaveBeenCalled();
  });

  it('whatsapp-echoes hands its payload to the echo ingest only', async () => {
    const payload = { object: 'whatsapp_business_account', entry: [] };
    await expect(
      processor.process(job('whatsapp-echoes', payload)),
    ).resolves.toEqual({ ok: true });
    expect(echoIngest.ingest).toHaveBeenCalledTimes(1);
    expect(echoIngest.ingest).toHaveBeenCalledWith(payload);
    expect(ingest.ingest).not.toHaveBeenCalled();
    expect(contactsIngest.ingest).not.toHaveBeenCalled();
  });

  it('whatsapp-history hands its payload to the history ingest only', async () => {
    const payload = { object: 'whatsapp_business_account', entry: [] };
    await expect(
      processor.process(job('whatsapp-history', payload)),
    ).resolves.toEqual({ ok: true });
    expect(historyIngest.ingest).toHaveBeenCalledTimes(1);
    expect(historyIngest.ingest).toHaveBeenCalledWith(payload);
    expect(ingest.ingest).not.toHaveBeenCalled();
    expect(echoIngest.ingest).not.toHaveBeenCalled();
    expect(contactsIngest.ingest).not.toHaveBeenCalled();
  });

  it('whatsapp-account-update hands its payload to the account updates only', async () => {
    const payload = { object: 'whatsapp_business_account', entry: [] };
    await expect(
      processor.process(job('whatsapp-account-update', payload)),
    ).resolves.toEqual({ ok: true });
    expect(accountUpdates.apply).toHaveBeenCalledTimes(1);
    expect(accountUpdates.apply).toHaveBeenCalledWith(payload);
    expect(ingest.ingest).not.toHaveBeenCalled();
    expect(historyIngest.ingest).not.toHaveBeenCalled();
  });

  it('a failing account update rejects, so the job retries', async () => {
    accountUpdates.apply.mockRejectedValue(new Error('db down'));
    await expect(
      processor.process(job('whatsapp-account-update', {})),
    ).rejects.toThrow('db down');
  });

  it('a failing history ingest rejects, so the job retries', async () => {
    historyIngest.ingest.mockRejectedValue(new Error('db down'));
    await expect(
      processor.process(job('whatsapp-history', {})),
    ).rejects.toThrow('db down');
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
