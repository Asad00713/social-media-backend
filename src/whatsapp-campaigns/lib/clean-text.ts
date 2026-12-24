// Text a person typed or pasted, made safe to store. Postgres refuses a NUL
// and half an emoji (a lone surrogate) in text and jsonb, which would turn a
// save into a 500.

export const cleanText = (text: string): string =>
  text.replace(/[\0\p{Cs}]/gu, '');

/** The same for every string inside a plain JSON value. */
export const cleanJson = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value), (_key, v: unknown) =>
    typeof v === 'string' ? cleanText(v) : v,
  ) as T;
