import { metaError } from '../testing/run-world';
import { nextTryAt, outcomeOfCode, outcomeOfError } from './send-outcome';

const network = (code?: string) =>
  metaError(null, {
    httpStatus: 0,
    type: 'NETWORK',
    cause: new Error('wrapped', {
      cause: Object.assign(new Error('fetch failed'), { code }),
    }),
  });

describe('what a failed send means', () => {
  it.each([
    [131026, { kind: 'failed', reason: 'not_on_whatsapp' }],
    [131049, { kind: 'failed', reason: 'meta_limit' }],
    [131050, { kind: 'failed', reason: 'opted_out' }],
    [132000, { kind: 'failed', reason: 'values' }],
    [99999, { kind: 'failed', reason: 'other' }],
    [131000, { kind: 'retry' }],
    [130429, { kind: 'wait', scope: 'number' }],
    [131056, { kind: 'wait', scope: 'person' }],
    [131042, { kind: 'pause', reason: 'payment' }],
    [132015, { kind: 'pause', reason: 'template_paused' }],
    [190, { kind: 'pause', reason: 'number' }],
    [200, { kind: 'pause', reason: 'number' }],
  ])('Meta code %i', (code, outcome) => {
    expect(outcomeOfCode(code)).toMatchObject(outcome);
  });

  it('sends again only what surely didn’t leave', () => {
    expect(outcomeOfError(network('ECONNREFUSED')).kind).toBe('retry');
    expect(outcomeOfError(network('ECONNRESET')).kind).toBe('unclear');
    expect(outcomeOfError(network()).kind).toBe('unclear');
    expect(outcomeOfError(metaError(null, { httpStatus: 502 })).kind).toBe(
      'unclear',
    );
    expect(outcomeOfError(new Error('cut off')).kind).toBe('unclear');
    expect(outcomeOfError(metaError(131026)).kind).toBe('failed');
  });

  it('waits longer each time, three tries in all', () => {
    const now = new Date(0);
    expect(nextTryAt(1, now)?.getTime()).toBe(60_000);
    expect(nextTryAt(2, now)?.getTime()).toBe(300_000);
    expect(nextTryAt(3, now)).toBeNull();
  });
});
