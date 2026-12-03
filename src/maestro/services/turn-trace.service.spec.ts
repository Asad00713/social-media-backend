/**
 * The db module is a live pool at import time, so it is replaced wholesale.
 * `inserted` captures the row the service built, which is its whole contract:
 * one row per turn, never throwing.
 */
const inserted: Record<string, unknown>[] = [];
/** Set by a test that wants the insert to fail. */
let insertError: Error | null = null;

jest.mock('../../drizzle/db', () => ({
  db: {
    insert: () => ({
      values: (row: Record<string, unknown>) => {
        if (insertError) return Promise.reject(insertError);
        inserted.push(row);
        return Promise.resolve();
      },
    }),
  },
}));

import { Logger } from '@nestjs/common';
import { TurnTraceService, type TurnTraceInput } from './turn-trace.service';
import { STEP_FIELD_MAX_BYTES } from '../trace/truncate';

const STARTED = new Date('2026-12-02T10:00:00.000Z');
const ENDED = new Date('2026-12-02T10:00:04.250Z');

function input(over: Partial<TurnTraceInput> = {}): TurnTraceInput {
  return {
    messageId: 'turn-1',
    workspaceId: 'ws-1',
    userId: 'user-1',
    conversationId: 'conv-1',
    model: 'claude-haiku-4-5',
    status: 'complete',
    startedAt: STARTED,
    endedAt: ENDED,
    inputTokens: 4200,
    outputTokens: 310,
    costUsd: 0.0123456,
    billedCredits: 46,
    thinkingChars: 180,
    steps: [
      {
        seq: 1,
        name: 'list_posts',
        args: { status: 'draft' },
        ok: true,
        durationMs: 120,
        output: 'two drafts',
      },
    ],
    ...over,
  };
}

describe('TurnTraceService.record', () => {
  let service: TurnTraceService;

  beforeEach(() => {
    inserted.length = 0;
    insertError = null;
    service = new TurnTraceService();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('writes one row carrying the turn identity', async () => {
    await expect(service.record(input())).resolves.toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      messageId: 'turn-1',
      workspaceId: 'ws-1',
      userId: 'user-1',
      conversationId: 'conv-1',
      model: 'claude-haiku-4-5',
      status: 'complete',
    });
  });

  it('MEASURES the duration rather than leaving it to a reader', async () => {
    await service.record(input());
    // The whole point of the column: 4.25s, in ms, computed once at write time
    // instead of re-derived from two timestamps on every operator query.
    expect(inserted[0].durationMs).toBe(4250);
  });

  it('never writes a negative duration', async () => {
    // A clock that steps backwards mid-turn (NTP correction) must not put a
    // negative into a column operators SUM and AVG.
    await service.record(input({ startedAt: ENDED, endedAt: STARTED }));
    expect(inserted[0].durationMs).toBe(0);
  });

  it('keeps the cost estimate the codebase used to throw away', async () => {
    await service.record(input());
    // A string, because numeric() is a string in Drizzle, at the column's own
    // scale of 6 — not rounded to cents, since a turn can cost less than one.
    expect(inserted[0].costUsd).toBe('0.012346');
  });

  it('records a null cost rather than a zero when none was reported', async () => {
    // Zero and unknown are different facts. A runtime that reports no cost
    // must not look like a turn that was free.
    await service.record(input({ costUsd: null }));
    expect(inserted[0].costUsd).toBeNull();
  });

  it('records the credits the workspace was actually charged', async () => {
    await service.record(input({ billedCredits: 46 }));
    expect(inserted[0].billedCredits).toBe(46);
  });

  it('records zero credits for a BYOK turn, not null', async () => {
    // BYOK is charged nothing, which is a known amount. Null would read as
    // "never metered" — the state of a turn that died before the model ran.
    await service.record(input({ billedCredits: 0 }));
    expect(inserted[0].billedCredits).toBe(0);
  });

  it('counts thinking rather than storing it', async () => {
    await service.record(input({ thinkingChars: 180 }));
    expect(inserted[0].thinkingChars).toBe(180);
    expect(JSON.stringify(inserted[0])).not.toContain('thinkingText');
  });

  it('applies the truncation caps on the way in', async () => {
    // The cap belongs to the write, not to the caller: a caller that forgot
    // would otherwise be the thing that puts an unbounded row on prod.
    await service.record(
      input({
        steps: [
          {
            seq: 1,
            name: 'search_media',
            args: { q: 'x'.repeat(STEP_FIELD_MAX_BYTES + 1000) },
            ok: true,
            durationMs: 90,
          },
        ],
      }),
    );
    const steps = inserted[0].steps as { args: unknown }[];
    expect(steps[0].args).toMatchObject({ truncated: true });
  });

  it('returns false and does NOT throw when the insert fails', async () => {
    // The contract. A turn that already answered the user must not fail over
    // its own diagnostics — the answer is the product, the trace is not.
    insertError = new Error('relation "maestro_turn_traces" does not exist');
    await expect(service.record(input())).resolves.toBe(false);
  });

  it('logs the failure, so a silent trace outage is still visible', async () => {
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    insertError = new Error('unique constraint violated');
    await service.record(input());
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('turn-1'));
  });

  it('records a stopped turn, with its status', async () => {
    await service.record(input({ status: 'stopped' }));
    expect(inserted[0].status).toBe('stopped');
  });

  it('accepts a NULL messageId, for a turn whose row was deleted', async () => {
    // The product deletes the turn row when a turn produced nothing a reader
    // should see. The work still happened, so the trace still goes in — and it
    // must NOT name the dead row: `ON DELETE SET NULL` fires only when the
    // parent dies AFTER the child exists, so naming an already-deleted row is
    // a plain foreign-key violation (verified against Postgres 17).
    await expect(service.record(input({ messageId: null }))).resolves.toBe(
      true,
    );
    expect(inserted[0].messageId).toBeNull();
    // Still findable without it.
    expect(inserted[0]).toMatchObject({
      workspaceId: 'ws-1',
      conversationId: 'conv-1',
    });
  });

  it('still logs usefully when there is no message id to name', async () => {
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    insertError = new Error('db down');
    await service.record(input({ messageId: null }));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('row deleted'));
  });

  it('records a turn that called no tools at all', async () => {
    await service.record(input({ steps: [] }));
    expect(inserted[0].steps).toEqual([]);
  });
});
