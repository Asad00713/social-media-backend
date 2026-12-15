import { TemplateEventsService } from './template-events.service';

// No HTTP: the db is a stub that records what was inserted. Undici is guarded
// anyway so a stray Graph import fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const mockFetchCalls = { n: 0 };
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = (() => {
    mockFetchCalls.n++;
    return Promise.reject(new Error('fetch is stubbed in this spec'));
  }) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

function stubExec() {
  const inserted: Array<Record<string, any>> = [];
  const exec = {
    insert: () => ({
      values: (v: Record<string, any>) => {
        inserted.push(v);
        return Promise.resolve();
      },
    }),
  };
  return { exec, inserted };
}

const base = {
  templateId: 't-1',
  workspaceId: 'ws-1',
  actorUserId: null,
};

describe('TemplateEventsService.record', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    expect(mockFetchCalls.n).toBe(0);
    expect(mockUndiciCalls.n).toBe(0);
  });

  it('edited + status_changed written together come out in write order', async () => {
    // The same millisecond for both writes, as inside one transaction.
    jest.spyOn(Date, 'now').mockReturnValue(1_765_000_000_000);
    const service = new TemplateEventsService({} as never);
    const { exec, inserted } = stubExec();

    await service.record(exec as never, {
      ...base,
      type: 'edited',
      data: { countsTowardQuota: true },
    });
    await service.record(exec as never, {
      ...base,
      type: 'status_changed',
      fromStatus: 'APPROVED',
      toStatus: 'PENDING',
    });

    const [edited, status] = inserted.map((e) => e.createdAt as Date);
    expect(status.getTime()).toBeGreaterThan(edited.getTime());
    const byTime = [...inserted].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
    // Newest first, as eventsOf reads them.
    expect(byTime.map((e) => e.type)).toEqual(['status_changed', 'edited']);
  });

  it('never goes backwards when the clock does', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(2_000);
    const service = new TemplateEventsService({} as never);
    const { exec, inserted } = stubExec();
    await service.record(exec as never, { ...base, type: 'edited' });
    now.mockReturnValue(1_000);
    await service.record(exec as never, { ...base, type: 'status_changed' });
    expect(inserted.map((e) => (e.createdAt as Date).getTime())).toEqual([
      2_000, 2_001,
    ]);
  });

  it('uses the clock once it is ahead again, and keeps a createdAt the caller gave', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(5_000);
    const service = new TemplateEventsService({} as never);
    const { exec, inserted } = stubExec();
    await service.record(exec as never, { ...base, type: 'edited' });
    now.mockReturnValue(9_000);
    await service.record(exec as never, { ...base, type: 'edited' });
    const given = new Date('2026-01-01T00:00:00.000Z');
    await service.record(exec as never, {
      ...base,
      type: 'test_sent',
      createdAt: given,
    });
    expect(inserted.map((e) => (e.createdAt as Date).getTime())).toEqual([
      5_000,
      9_000,
      given.getTime(),
    ]);
  });
});
