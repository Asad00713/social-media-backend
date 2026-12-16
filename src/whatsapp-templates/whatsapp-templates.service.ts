import { Injectable } from '@nestjs/common';
import { resolveRejectionReason } from './lib/template-transitions';

// Lives with the status planner now (lib/template-transitions); re-exported so
// older importers keep one source.
export { resolveRejectionReason };

/**
 * What is left of the original template service. Delete moved to
 * `TemplateGroupOpsService` (spec 5.6.4, BE-2); the class stays registered
 * and exported so existing module wiring keeps resolving.
 */
@Injectable()
export class WhatsAppTemplatesService {}
