import { undoFor, type PatchConversationBody, type PatchState } from './undo';

const L = new Date('2026-10-30T09:00:00.000Z');
const open: PatchState = {
  status: 'open',
  laterUntil: null,
  laterUntilReply: false,
  assigneeUserId: null,
};
const later = (o: Partial<PatchState> = {}): PatchState => ({
  ...open,
  status: 'later',
  laterUntil: L,
  ...o,
});

type Row = [string, PatchConversationBody, PatchState, PatchConversationBody];

describe('undoFor', () => {
  it.each<Row>([
    [
      'undo of a Later restores open',
      { status: 'later', laterUntil: L.toISOString() },
      open,
      { status: 'open' },
    ],
    [
      'back to All from a timed Later',
      { status: 'open' },
      later(),
      { status: 'later', laterUntil: L.toISOString(), laterUntilReply: false },
    ],
    ['assign', { assigneeUserId: 'u2' }, open, { assigneeUserId: null }],
    [
      'status + assignee',
      { status: 'later', laterUntilReply: true, assigneeUserId: 'u2' },
      { ...open, assigneeUserId: 'u1' },
      { status: 'open', assigneeUserId: 'u1' },
    ],
    [
      'laterPreset is never copied (D18)',
      { status: 'later', laterPreset: 'tomorrow' },
      open,
      { status: 'open' },
    ],
    [
      'laterUntil alone is not a status change',
      { laterUntil: '2026-11-01T00:00:00.000Z' },
      later({ laterUntilReply: true }),
      {},
    ],
    [
      'laterPreset alone is not a status change',
      { laterPreset: 'tomorrow' },
      later(),
      {},
    ],
    [
      'laterUntilReply alone is not a status change',
      { laterUntilReply: true },
      later(),
      {},
    ],
    [
      'laterUntilReply is emitted only when prev was later',
      { status: 'later', laterUntilReply: true },
      open,
      { status: 'open' },
    ],
    [
      'later prev with no time keeps laterUntil null',
      { status: 'open' },
      later({ laterUntil: null, laterUntilReply: true }),
      { status: 'later', laterUntil: null, laterUntilReply: true },
    ],
    [
      'unrelated keys are not undone',
      { assigneeUserId: 'u2' },
      later(),
      { assigneeUserId: null },
    ],
  ])('%s', (_name, patch, prev, expected) => {
    expect(undoFor(patch, prev)).toEqual(expected);
  });
});
