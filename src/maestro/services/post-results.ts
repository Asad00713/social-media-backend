/**
 * The post-write results a Maestro reply keeps, so the post card it drew is
 * still there on reload.
 *
 * Stored in message metadata as `maestroPostResults`: every successful
 * compose_post / manage_post / publish_post result of the turn, in order, as
 * `{ tool, data }` — `data` is the tool's parsed JSON payload, exactly what
 * the live `tool_result` event carried. The frontend replays each entry
 * through the same reader it uses live (`postToolStep(tool, data)`), so the
 * stored and the live card cannot drift apart.
 */

/** The tools whose results draw or update a post card. */
const POST_RESULT_TOOLS: ReadonlySet<string> = new Set([
  'compose_post',
  'manage_post',
  'publish_post',
]);

/** One stored post-write result. */
export interface MaestroPostResult {
  tool: string;
  data: Record<string, unknown>;
  /** The tool call that wrote it (the id the live SSE events carry). */
  toolCallId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The entry to store for one tool result, or null when it is not a
 * successful post write: another tool, a confirm card (a question, not a
 * write), or a failure (the reply already says what went wrong).
 *
 * A success is usually wrapped in a `kind:'refs'` payload carrying the
 * post's chip; the post body is inside it.
 */
export function postResultOf(
  tool: string | undefined,
  data: unknown,
): MaestroPostResult | null {
  if (!tool || !POST_RESULT_TOOLS.has(tool) || !isRecord(data)) return null;
  const inner = data.kind === 'refs' && isRecord(data.data) ? data.data : data;
  if (inner.kind !== 'post' || inner.ok !== true) return null;
  if (typeof inner.action !== 'string') return null;
  return { tool, data };
}
