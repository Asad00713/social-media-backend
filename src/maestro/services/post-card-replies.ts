import { isConfirmCard } from '../tools/confirm';
import {
  isReferencePayload,
  referenceMarker,
  type EntityReference,
} from '../tools/references';

/**
 * The short, fixed replies for turns that act WITHOUT the model — a preview
 * card's button, or an approved confirm card on one of the post tools.
 *
 * Written here rather than generated: there is nothing left to decide, and a
 * model round-trip would only reintroduce the chance of it re-asking. Each
 * reply cites the post it touched with its `[[ref:id]]` marker, so the chip
 * the tool result carries is clickable in the sentence.
 */

/** Tools whose results these replies know how to describe. */
export const POST_COMPOSE_TOOLS = new Set([
  'create_post',
  'schedule_post',
  'publish_post',
]);

/** A tool result's failure message, or null when it did not fail. */
export function failureOf(data: unknown): string | null {
  if (!data || typeof data !== 'object') return 'the action failed.';
  const d = data as { ok?: unknown; message?: unknown; error?: unknown };
  if (typeof d.error === 'string') return d.error;
  if (d.ok === false) {
    return typeof d.message === 'string' && d.message
      ? d.message
      : 'the action failed.';
  }
  return null;
}

/** The first post a result names — the one it created or acted on. */
export function postIdOf(data: unknown): string | null {
  if (!isReferencePayload(data)) return null;
  const ref = data.refs.find((r) => r.kind === 'post' || r.kind === 'draft');
  return ref ? ref.id : null;
}

/** Every reference a result carries, for the message record. */
export function refsOf(data: unknown): EntityReference[] {
  return isReferencePayload(data) ? data.refs : [];
}

/** One line for one step of a post action. */
export function replyFor(tool: string, data: unknown): string {
  if (isConfirmCard(data)) {
    return tool === 'publish_post'
      ? 'Confirm to publish it now.'
      : 'Confirm the time and I will schedule it.';
  }
  const failed = failureOf(data);
  if (failed) return `That did not go through: ${failed}`;

  const id = postIdOf(data);
  const body = isReferencePayload(data)
    ? ((data.data ?? {}) as Record<string, unknown>)
    : {};
  const cite = id ? referenceMarker(id) : 'the post';

  switch (body.action) {
    case 'drafted':
      return `Saved as a draft: ${cite}.`;
    case 'scheduled':
      return typeof body.localTime === 'string' && body.localTime
        ? `Scheduled ${cite} for ${body.localTime}.`
        : `Scheduled ${cite}.`;
    case 'published':
      // Not "Published" when a platform failed: the user would stop looking.
      return body.status === 'published'
        ? `Published ${cite}.`
        : `Publishing finished as ${String(body.status).replace(/_/g, ' ')} — ${cite} has the details.`;
    default:
      return 'Done.';
  }
}
