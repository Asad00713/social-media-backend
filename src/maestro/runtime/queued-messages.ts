/**
 * Shared by both runtimes for the mid-turn message queue: what a queued
 * message looks like to the model, and when it must NOT be picked up.
 *
 * Hand-rolled (product-specific): the wording and the pause rule are ours.
 */

/**
 * The opening line of a steered message, in both runtimes.
 *
 * Only a message the triage judged to be about the work in progress reaches
 * the model mid-turn (see queued-message-triage.ts), so it is framed as an
 * ADDITION to that work. A bare "the user sent a new message" read as a new
 * request that replaced the old one: in production a mid-search addition got
 * the only answer and the researched question was never written up.
 */
export const STEERED_MESSAGE_PREAMBLE =
  'The user added this while you were working. It does not replace their earlier request unless it clearly corrects, changes or cancels it: apply it to the current work, and still deliver what was asked.';

/**
 * The text a steered message reaches the model as. Both runtimes send exactly
 * this: the Messages API as a text block after the tool results, the Agent SDK
 * as the content of the user message it pushes with `priority: 'next'`.
 */
export function queuedMessageText(text: string): string {
  return `${STEERED_MESSAGE_PREAMBLE}\n\n${text}`;
}

/**
 * True when a tool's result is a question card (a confirm gate or ask_user).
 *
 * Such a card ends the turn: the user answers it as a new message. Picking a
 * queued message up in the same round would hand the model a second thing to
 * act on while it is meant to be waiting for the answer, so the queue is left
 * alone and the message goes back to the client when the turn ends.
 */
export function isQuestionOutput(text: string): boolean {
  try {
    const data = JSON.parse(text) as { kind?: unknown } | null;
    return Boolean(
      data && typeof data === 'object' && data.kind === 'question',
    );
  } catch {
    return false;
  }
}
