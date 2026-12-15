import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { whatsappMessageTemplates } from '../drizzle/schema/whatsapp-templates.schema';
import { WhatsAppService } from '../channels/services/whatsapp.service';
import { resolveRejectionReason } from './lib/template-transitions';
import { TemplateDraftsService } from './template-drafts.service';
import { TemplateReadService } from './template-read.service';
import { WabaResolver } from './waba-resolver.service';
import { templateError, validationFailed } from './whatsapp-template-errors';

// Lives with the status planner now (lib/template-transitions); re-exported so
// older importers keep one source.
export { resolveRejectionReason };

const t = whatsappMessageTemplates;

@Injectable()
export class WhatsAppTemplatesService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly whatsapp: WhatsAppService,
    private readonly wabas: WabaResolver,
    private readonly reads: TemplateReadService,
    private readonly drafts: TemplateDraftsService,
  ) {}

  /**
   * `DELETE /:id?scope=language` (spec 5.6.4), one language row.
   * - DRAFT: local only; Meta never saw it.
   * - SUBMITTING: NOT_A_DRAFT. The in-flight submit must finish (or revert)
   *   first, or its completion would write into a row that is gone.
   * - A Meta row: Meta first, with the WABA's acting token, and only then the
   *   local row. If Meta refuses, its error propagates and the local row
   *   survives, so the list never shows a template as gone that still exists.
   *
   * BE-2 adds `scope=all`, the Meta error mapping (spec 5.11) and the name
   * lock for a row that was ever approved.
   */
  async deleteTemplate(
    workspaceId: string,
    id: string,
    scope: 'language',
  ): Promise<void> {
    // Only 'language' until BE-2. The query DTO refuses anything else; this
    // keeps a direct caller from getting a one-row delete for a group delete.
    if (scope !== 'language') {
      throw validationFailed([
        { path: 'scope', rule: 'shape', message: 'Must be language.' },
      ]);
    }
    const row = await this.reads.findRowInWorkspace(workspaceId, id);
    const status = row.status.toUpperCase();

    if (status === 'DRAFT') {
      await this.drafts.deleteDraft(workspaceId, id);
      return;
    }
    if (status === 'SUBMITTING') throw templateError('NOT_A_DRAFT');

    // A Meta row without a Meta id cannot be addressed there; only the local
    // copy goes (as before).
    if (row.metaTemplateId) {
      const acting = await this.wabas.resolveActing(workspaceId, row.wabaId);
      await this.whatsapp.deleteMessageTemplate(
        acting.accessToken,
        row.wabaId,
        row.name,
        row.metaTemplateId,
      );
    }

    await this.db
      .delete(t)
      .where(and(eq(t.id, id), eq(t.workspaceId, workspaceId)));
  }
}
