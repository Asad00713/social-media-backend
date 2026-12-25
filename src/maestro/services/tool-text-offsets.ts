/**
 * Where in a reply's text each tool call happened, so the chat can draw a
 * reply as text → tools → cards in the order they happened, live and on
 * reload.
 *
 * Live: `tool_executing.textOffset` is the number of characters of reply text
 * the client had received in `message_stream` tokens when the call started.
 * The service flushes the text it was holding back (see `flushEnd`) before it
 * sends the event, so the count is exactly what is on screen.
 *
 * Stored: `maestroToolTextOffsets[toolCallId]` counts characters of the
 * STORED `content` — the streamed text with the follow-ups line cut off and
 * then trimmed. The trim can only remove leading and trailing whitespace, so
 * a stored offset is the live one minus the leading whitespace trimmed,
 * clamped to the stored text: `content.slice(0, offset)` is the text before
 * the call, `content.slice(offset)` the text after it.
 *
 * Both runtimes stream text as `text_delta` before the `tool_call` it
 * precedes, and both name a call by the model's tool_use id, so this is
 * computed once here for both.
 */

/**
 * How far the held-back text can be flushed when a tool call starts.
 *
 * The stream holds back the last (marker length - 1) characters in case they
 * begin the follow-ups marker. At a tool call that caution is only needed
 * when the text really ends in a prefix of the marker; anything else is
 * reply text and is sent, so the offset matches what the user sees.
 */
export function flushEnd(
  raw: string,
  emittedLen: number,
  marker: string,
): number {
  for (let k = Math.min(marker.length - 1, raw.length); k > 0; k--) {
    if (raw.endsWith(marker.slice(0, k))) {
      return Math.max(emittedLen, raw.length - k);
    }
  }
  return Math.max(emittedLen, raw.length);
}

/**
 * Live offsets (characters streamed) mapped onto the stored text.
 *
 * `shown` is the streamed reply before the trim — the text up to the
 * follow-ups marker; the stored content is `shown.trim()`.
 */
export function storedToolTextOffsets(
  live: Readonly<Record<string, number>>,
  shown: string,
): Record<string, number> {
  const stored = shown.trim();
  const lead = shown.length - shown.trimStart().length;
  const out: Record<string, number> = {};
  for (const [id, at] of Object.entries(live)) {
    out[id] = Math.min(stored.length, Math.max(0, at - lead));
  }
  return out;
}
