import { and, eq, isNotNull } from 'drizzle-orm';
import { db, type DbOrTx } from '../drizzle/db';
import {
  whatsappMessageTemplates,
  type WhatsAppMessageTemplate,
} from '../drizzle/schema/whatsapp-templates.schema';
import { toMetaLanguage } from './lib/template-language';

/**
 * The Meta template a send resolves by name, within one workspace and WABA.
 *
 * Rows are kept once per WABA (on its lowest channel), so the sending channel's
 * own id is the wrong key: a second number on the same WABA would miss them.
 * Drafts may share a name with a real template, so only rows Meta has given an
 * id are candidates. The language is matched in the stored `en_US` form even
 * when the caller passes `en-US`.
 *
 * `executor` defaults to the app db; a caller already inside a transaction (or
 * a DB spec) passes its own handle.
 */
export function findMetaTemplateByName(
  args: { workspaceId: string; wabaId: string; name: string; language: string },
  executor: DbOrTx = db,
): Promise<WhatsAppMessageTemplate | undefined> {
  return executor.query.whatsappMessageTemplates.findFirst({
    where: and(
      eq(whatsappMessageTemplates.workspaceId, args.workspaceId),
      eq(whatsappMessageTemplates.wabaId, args.wabaId),
      eq(whatsappMessageTemplates.name, args.name),
      eq(whatsappMessageTemplates.language, toMetaLanguage(args.language)),
      isNotNull(whatsappMessageTemplates.metaTemplateId),
    ),
  });
}

/**
 * One template by id, within one workspace and WABA (the Inbox picker's row).
 * Like the name lookup it keys on the WABA, never the sending channel, so a
 * thread on a second number finds the row stored on the first. The status is
 * the caller's to check: a rejected or paused row is still found here. A draft
 * (no Meta id yet) is not: it was never submitted, so it is a 404, not a 409.
 */
export function findTemplateById(
  args: { workspaceId: string; wabaId: string; id: string },
  executor: DbOrTx = db,
): Promise<WhatsAppMessageTemplate | undefined> {
  return executor.query.whatsappMessageTemplates.findFirst({
    where: and(
      eq(whatsappMessageTemplates.id, args.id),
      eq(whatsappMessageTemplates.workspaceId, args.workspaceId),
      eq(whatsappMessageTemplates.wabaId, args.wabaId),
      isNotNull(whatsappMessageTemplates.metaTemplateId),
    ),
  });
}
