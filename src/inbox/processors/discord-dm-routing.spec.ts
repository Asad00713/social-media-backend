import { pickDmRows } from './discord-dm-routing';

describe('pickDmRows', () => {
  const A = { id: 1 };
  const B = { id: 2 };

  it('prefers the workspace that already holds this DM', () => {
    expect(pickDmRows([A, B], new Set([2]))).toEqual([B]);
  });

  it('sends to every member server when none holds the DM yet', () => {
    expect(pickDmRows([A, B], new Set())).toEqual([A, B]);
  });

  it('ignores a thread held by a workspace whose server the sender is not in', () => {
    expect(pickDmRows([A], new Set([9]))).toEqual([A]);
  });

  it('returns nothing when the sender is in no connected server', () => {
    expect(pickDmRows([], new Set([1]))).toEqual([]);
  });
});
