/**
 * Which connected Discord rows a guild-less DM to the shared bot belongs to.
 *
 * `members` are the live rows whose server has the sender as a member. Among
 * them, the rows whose inbox already holds this DM conversation win: a member
 * of two customers' servers keeps talking to the workspace they started with.
 * A row that holds the thread but whose server the sender is NOT in never
 * qualifies, so a conversation delivered to the wrong workspace before the fix
 * stops receiving.
 */
export function pickDmRows<R extends { id: number }>(
  members: R[],
  holdingThreadIds: ReadonlySet<number>,
): R[] {
  const holding = members.filter((r) => holdingThreadIds.has(r.id));
  return holding.length > 0 ? holding : members;
}
