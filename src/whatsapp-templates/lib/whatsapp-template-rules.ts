// The server's half of the §6 rules: what blocks a submit. The frontend runs
// the same engine live (its `lib/rules*.ts`); this is a port of it, split the
// same way (`-checklist` = §6.1 rows, `-fields` = §6.2 field rules). Both sides
// run the shared golden table `whatsapp-template-rules.golden.json`, a byte
// copy of the frontend's `lib/rules-golden-cases.json`.
// Hand-rolled on purpose: these are Meta's rejection reasons in our words.

import type { Readiness } from '../types/readiness';
import type { TemplateSpec } from '../types/template-spec.types';
import {
  categoryHintOf,
  checklistRows,
  type ChecklistRuleId,
} from './whatsapp-template-rules-checklist';
import {
  fieldIssues,
  type FieldRuleId,
} from './whatsapp-template-rules-fields';

/**
 * Every rule a submit can be refused for: the §6.1 rows that block (all but
 * `name.free`, checked by the name service, and the two warnings) and every
 * §6.2 field rule.
 */
export type RuleId =
  | Exclude<ChecklistRuleId, 'name.free' | 'marketing.optout' | 'utility.reads'>
  | FieldRuleId;

export interface RuleIssue {
  /** Spec-relative dot path (`body.text`, `buttons.1.text`); never `spec.`-prefixed, never empty. */
  path: string;
  rule: RuleId;
  message: string;
}

export interface RuleValidationContext {
  readiness: Readiness | null;
  /** `fix` (a rejected template being edited) words `body.edges` as Meta's reason. Default `draft`. */
  mode?: 'draft' | 'edit' | 'fix';
}

const WARNINGS: readonly ChecklistRuleId[] = [
  'marketing.optout',
  'utility.reads',
];

/**
 * The blocking issues of `spec` (`bad` and `todo` rows, then every field
 * rule), in §6 table order. A row's message is its sub, or its label when it
 * has none; a field rule's is the frontend's copy. The name is not checked
 * here (TemplateNamesService owns it). `ready.*` never fails on `unknown`.
 */
export function validateTemplateSpec(
  spec: TemplateSpec,
  ctx: RuleValidationContext,
): RuleIssue[] {
  const rows = checklistRows(spec, {
    name: 'available',
    isNameFixed: true,
    readiness: ctx.readiness,
    mode: ctx.mode ?? 'draft',
    hasSubmitAttempt: true,
    headerRefused: false,
    categoryHint: categoryHintOf(spec),
  });
  const blocking: RuleIssue[] = rows
    .filter(
      (r) =>
        (r.state === 'bad' || r.state === 'todo') &&
        r.id !== 'name.free' &&
        !WARNINGS.includes(r.id),
    )
    .map((r) => ({
      path: r.path,
      rule: r.id as RuleId,
      message: r.sub ?? r.label,
    }));
  return [...blocking, ...fieldIssues(spec)];
}
