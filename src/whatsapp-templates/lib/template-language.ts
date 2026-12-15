/**
 * A language code in Meta's form: `en_US`, never `en-US` (spec 2.2). Every
 * write stores this form, because reconcile, adoption and submit compare the
 * stored language with Meta's as raw strings.
 */
export function toMetaLanguage(code: string): string {
  return code.replace(/-/g, '_');
}
