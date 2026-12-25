import { flushEnd, storedToolTextOffsets } from './tool-text-offsets';

const MARKER = '__FOLLOWUPS__';

describe('flushEnd', () => {
  it('sends everything when the text cannot be starting the marker', () => {
    expect(flushEnd('Here is the plan.', 5, MARKER)).toBe(17);
  });

  it('holds back only a real marker prefix at the tail', () => {
    expect(flushEnd('Done. __FOLL', 0, MARKER)).toBe('Done. '.length);
    expect(flushEnd('Done. _', 0, MARKER)).toBe('Done. '.length);
  });

  it('never goes back on what was already sent', () => {
    expect(flushEnd('ab__F', 4, MARKER)).toBe(4);
    expect(flushEnd('', 0, MARKER)).toBe(0);
  });
});

describe('storedToolTextOffsets', () => {
  it('maps live offsets onto the trimmed stored text', () => {
    const shown = '\n\n  Let me check.Here it is.  \n';
    const stored = shown.trim();
    const live = { a: 0, b: '\n\n  Let me check.'.length, c: shown.length };
    const out = storedToolTextOffsets(live, shown);
    expect(out).toEqual({ a: 0, b: 'Let me check.'.length, c: stored.length });
    expect(stored.slice(0, out.b)).toBe('Let me check.');
    expect(stored.slice(out.b)).toBe('Here it is.');
  });

  it('is the identity when nothing was trimmed', () => {
    expect(storedToolTextOffsets({ x: 3 }, 'abcdef')).toEqual({ x: 3 });
  });

  it('every offset lies inside the stored text', () => {
    const shown = '  hi  ';
    const out = storedToolTextOffsets({ a: 0, b: 1, c: 4, d: 99 }, shown);
    for (const at of Object.values(out)) {
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThanOrEqual(shown.trim().length);
    }
  });
});
