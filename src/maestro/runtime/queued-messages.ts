/**
 * Shared by both runtimes for the mid-turn message queue: what a queued
 * message looks like to the model, and when it must NOT be picked up.
 *
 * Hand-rolled (product-specific): the wording and the pause rule are ours.
 */

/**
 * The words around a queued message in the Messages-API runtime.
 *
 * Mirrors the framing Claude Code itself gives a message the user typed while
 * it worked (the Agent SDK runtime gets that framing from the CLI), so both
 * runtimes show the model the same thing.
 */
export function queuedMessageText(text: string): string {
  return `The user sent a new message while you were working:\n${text}`;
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
