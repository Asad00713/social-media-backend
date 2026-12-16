// The reconcile and throttle tests moved with the code to
// lib/template-reconcile.spec.ts (per-WABA sync, Task 10), and the delete to
// services/template-group-ops.delete.spec.ts (BE-2 Task 10). What stays here
// is the re-export the webhook path imports from this service.
import { resolveRejectionReason } from './whatsapp-templates.service';

describe('resolveRejectionReason', () => {
  it('leaves an absent reason untouched (does not write the column)', () => {
    expect(resolveRejectionReason(undefined)).toBeUndefined();
  });

  it('persists an explicit null as null, not as "no change"', () => {
    expect(resolveRejectionReason(null)).toBeNull();
  });

  it('normalizes the NONE sentinel to null', () => {
    expect(resolveRejectionReason('NONE')).toBeNull();
  });

  it('passes a real reason through unchanged', () => {
    expect(resolveRejectionReason('INCORRECT_CATEGORY')).toBe(
      'INCORRECT_CATEGORY',
    );
  });
});
