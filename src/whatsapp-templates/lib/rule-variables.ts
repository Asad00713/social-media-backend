// The variable slots the §6 rules read. A port of the frontend's
// `lib/variables.ts` (`VAR_TOKEN`, `tokensIn`, `isDynamicUrl`, `varSlots`,
// `slotId`), kept literal so both sides find the same variables in the same
// order; change both together. BE-1's `extractVariables` is stricter on
// purpose (it only reads valid keys); the rules need the bad ones too.

import type {
  ButtonSpec,
  TemplateSpec,
  VariableSpec,
} from '../types/template-spec.types';

export type VarComponent = VariableSpec['component'];

/** One variable position in the template, before its sample is attached. */
export interface VarSlot {
  component: VarComponent;
  key: string;
  buttonIndex?: number;
  cardIndex?: number;
}

/**
 * Any `{{…}}`, contents trimmed. Broader than a valid key on purpose: §6.2
 * `body.braces` / `body.var.chars` need the bad ones. It is `/g`: use it with
 * `matchAll` or `replace`, never `.test()` / `.exec()` (they keep `lastIndex`).
 */
export const VAR_TOKEN = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** A key the parser extracts: letters, digits and `_`. */
const VALID_KEY = /^[A-Za-z0-9_]+$/;
/** A dynamic URL ends with Meta's one fixed suffix; it is always key '1'. */
const DYNAMIC_URL_SUFFIX = '{{1}}';

/** The keys inside `{{…}}`, in order of first appearance, each once. */
export function tokensIn(text: string): string[] {
  const keys: string[] = [];
  for (const match of text.matchAll(VAR_TOKEN))
    if (!keys.includes(match[1])) keys.push(match[1]);
  return keys;
}

/** The variable comes from the URL's suffix, not from `urlType`. */
export function isDynamicUrl(url: string): boolean {
  return url.trimEnd().endsWith(DYNAMIC_URL_SUFFIX);
}

function textSlots(
  text: string,
  component: VarComponent,
  cardIndex?: number,
): VarSlot[] {
  return tokensIn(text)
    .filter((key) => VALID_KEY.test(key))
    .map((key) =>
      cardIndex === undefined
        ? { component, key }
        : { component, key, cardIndex },
    );
}

function buttonSlots(
  buttons: ButtonSpec[],
  component: 'BUTTON' | 'CARD_BUTTON',
  cardIndex?: number,
): VarSlot[] {
  const slots: VarSlot[] = [];
  buttons.forEach((button, buttonIndex) => {
    if (button.type !== 'URL' || !isDynamicUrl(button.url)) return;
    slots.push(
      cardIndex === undefined
        ? { component, key: '1', buttonIndex }
        : { component, key: '1', buttonIndex, cardIndex },
    );
  });
  return slots;
}

/**
 * Every variable position: header text, body, dynamic URL buttons, then each
 * card's body and its dynamic URL buttons. OTP has none (Meta fixes its text);
 * a media or location header has none.
 */
export function varSlots(spec: TemplateSpec): VarSlot[] {
  if (spec.type === 'OTP') return [];
  const header =
    spec.header?.format === 'TEXT' ? textSlots(spec.header.text, 'HEADER') : [];
  const cards = (spec.carousel?.cards ?? []).flatMap((card, cardIndex) => [
    ...(card.body ? textSlots(card.body.text, 'CARD_BODY', cardIndex) : []),
    ...buttonSlots(card.buttons, 'CARD_BUTTON', cardIndex),
  ]);
  return [
    ...header,
    ...textSlots(spec.body.text, 'BODY'),
    ...buttonSlots(spec.buttons, 'BUTTON'),
    ...cards,
  ];
}

/** A slot's identity: a header `{{1}}`, a body `{{1}}` and card 2's `{{1}}` differ. */
export function slotId(s: VarSlot): string {
  return `${s.component}:${s.cardIndex ?? ''}:${s.buttonIndex ?? ''}:${s.key}`;
}

/** Where a slot's variable is typed, as a spec-relative path (for `samples.all` without an entry). */
export function slotTextPath(s: VarSlot): string {
  switch (s.component) {
    case 'HEADER':
      return 'header.text';
    case 'BODY':
      return 'body.text';
    case 'BUTTON':
      return `buttons.${s.buttonIndex ?? 0}.url`;
    case 'CARD_BODY':
      return `carousel.cards.${s.cardIndex ?? 0}.body.text`;
    case 'CARD_BUTTON':
      return `carousel.cards.${s.cardIndex ?? 0}.buttons.${s.buttonIndex ?? 0}.url`;
  }
}
