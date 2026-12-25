// Which messages a launched campaign still sends, and what they say: the same
// answer for "Continue" and for the check the screen shows before it.

import type { DbType } from '../drizzle/db';
import type { Tx } from './audience.queries';
import type { LoadedMessage } from './campaign.repository';
import { firstOpenPosition } from './follow-up.queries';
import { readyMessages, type ReadyMessage } from './lib/readiness';
import type { ComingTime } from './times.queries';

type Next = Pick<ComingTime, 'plannedAt' | 'rules'> | null;

/** The first message as the next time of a repeat sends it, and all after it. */
export const messagesOfTime = (
  messages: LoadedMessage[],
  next: Next,
  now: Date,
): ReadyMessage[] =>
  readyMessages(messages).map((m) =>
    next
      ? {
          ...m,
          rules: next.rules ?? m.rules,
          afterMs: Math.max(0, next.plannedAt.getTime() - now.getTime()),
        }
      : m,
  );

/** The messages of a started campaign that still have someone to go to. */
export async function openMessages(
  db: DbType | Tx,
  {
    campaign,
    messages,
  }: { campaign: { id: string }; messages: LoadedMessage[] },
  next: Next,
  now: Date,
): Promise<ReadyMessage[]> {
  const from = await firstOpenPosition(db, campaign.id, now);
  return [
    ...readyMessages(messages, from),
    ...(next ? messagesOfTime(messages, next, now) : []),
  ];
}
