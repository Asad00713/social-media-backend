/**
 * Bounds for the `templateValues` map on a campaign slot.
 *
 * The map is written straight from the fill-in table, so it is user input
 * landing in a JSONB column with no column-level limit of its own. Without a
 * bound, one request could store an arbitrarily large object on every slot of
 * a campaign — so the shape is checked rather than trusted.
 */

/** A template with more blanks than this is not a fill-in form any more. */
export const MAX_TEMPLATE_BLANKS = 50;
/** Long enough for a paragraph-sized blank, short of an essay. */
export const MAX_TEMPLATE_VALUE_LENGTH = 2000;
/** Placeholder names come from `{{name}}` — letters, digits, _ and -. */
export const TEMPLATE_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface TemplateValuesProblem {
  reason: string;
}

/**
 * Validate a `templateValues` candidate.
 *
 * Returns the problem, or null when the value is acceptable. `undefined` is
 * acceptable: a slot that was never made from a template has no blanks, and
 * clearing them is a legitimate edit.
 */
export function checkTemplateValues(
  value: unknown,
): TemplateValuesProblem | null {
  if (value === undefined || value === null) return null;

  if (typeof value !== 'object' || Array.isArray(value)) {
    return { reason: 'templateValues must be an object' };
  }

  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_TEMPLATE_BLANKS) {
    return {
      reason: `templateValues may hold at most ${MAX_TEMPLATE_BLANKS} blanks`,
    };
  }

  for (const [key, v] of entries) {
    if (!TEMPLATE_KEY_PATTERN.test(key)) {
      return { reason: `"${key}" is not a valid placeholder name` };
    }
    if (typeof v !== 'string') {
      return { reason: `the value for "${key}" must be text` };
    }
    if (v.length > MAX_TEMPLATE_VALUE_LENGTH) {
      return {
        reason: `the value for "${key}" is longer than ${MAX_TEMPLATE_VALUE_LENGTH} characters`,
      };
    }
  }

  return null;
}
