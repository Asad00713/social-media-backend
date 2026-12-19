// Meta send errors → our SendErrorCode and its copy: spec §5.10 table.
// One pure function, used by the inbox send route (sync) and the delivery
// webhook ingest (async), so both say the same words.
//
// Hand-written: the codes and sentences are this product's own contract.

import type { MetaGraphError } from '../../channels/services/meta-graph';
import type { SendErrorCode } from '../../inbox/conversations/dto/contract';
import type { TemplateCategory } from '../types/template-spec.types';

export interface SendErrorMeta {
  code: number | null;
  title?: string | null;
  message?: string | null;
}

/**
 * What `sendErrorOf` reads from a Graph failure. A dropped connection
 * (`type === 'NETWORK'`) carries the runtime's own text ("fetch failed",
 * "getaddrinfo ENOTFOUND ..."), which people must never see, so its words are
 * left out.
 */
export function sendErrorMetaOf(err: MetaGraphError): SendErrorMeta {
  if (err.type === 'NETWORK') return { code: null, title: null, message: null };
  return {
    code: err.code,
    title: err.userTitle ?? err.message,
    message: err.userMessage,
  };
}

export interface SendErrorContext {
  firstName: string;
  templateName: string;
  category: TemplateCategory;
  /** Digits, with or without a leading `+`. */
  recipient: string;
  /** Already formatted ("4:20 PM"), or null when Meta gave no end time. */
  pausedUntil: string | null;
}

export interface MappedSendError {
  code: SendErrorCode;
  metaCode: number;
  title: string;
  detail: string;
  httpStatus: number;
  retryable: boolean;
}

const VALUES_INVALID = new Set([132000, 132005, 132007, 132012, 132018]);
const RATE_LIMITED = new Set([130429, 131056, 80007]);

function isUsNumber(recipient: string): boolean {
  return recipient.replace(/\D/g, '').startsWith('1');
}

/** Meta's own words, ending in exactly one full stop. */
function sentence(text: string): string {
  return `${text.trim().replace(/[.\s]+$/, '')}.`;
}

function platformDetail(meta: SendErrorMeta): string {
  const words = meta.title?.trim() || meta.message?.trim() || '';
  if (meta.code === null)
    return words === ''
      ? 'Meta didn’t return an error code.'
      : `Meta didn’t return an error code: ${sentence(words)}`;
  return words === ''
    ? `Meta error ${meta.code}.`
    : `Meta error ${meta.code}: ${sentence(words)}`;
}

export function sendErrorOf(
  meta: SendErrorMeta,
  ctx: SendErrorContext,
): MappedSendError {
  const metaCode = meta.code ?? 0;
  const { firstName, templateName } = ctx;
  const refused = (
    code: SendErrorCode,
    title: string,
    detail: string,
  ): MappedSendError => ({
    code,
    metaCode,
    title,
    detail,
    httpStatus: 422,
    retryable: false,
  });

  const code = meta.code;
  if (code === 131049) {
    if (ctx.category === 'MARKETING' && isUsNumber(ctx.recipient))
      return refused(
        'US_MARKETING',
        'Not delivered: WhatsApp doesn’t deliver marketing messages to US numbers.',
        'Meta error 131049. Send a utility template instead.',
      );
    return refused(
      'MARKETING_LIMIT',
      `Not delivered: ${firstName} has had the most marketing messages WhatsApp allows for now.`,
      'Meta error 131049. Try again after 24 hours, or send a utility template.',
    );
  }
  if (code === 131050)
    return refused(
      'MARKETING_OPTED_OUT',
      `Not delivered: ${firstName} turned off marketing messages from you.`,
      `Meta error 131050. Only utility templates and replies reach ${firstName} now.`,
    );
  if (code === 132015)
    return refused(
      'TEMPLATE_PAUSED',
      `Not sent: ${templateName} is paused by Meta.`,
      `Meta error 132015. Its quality is low. Try again ${
        ctx.pausedUntil === null ? 'later' : `after ${ctx.pausedUntil}`
      }, or pick another template.`,
    );
  if (code === 132016)
    return refused(
      'TEMPLATE_DISABLED',
      `Not sent: ${templateName} is disabled.`,
      'Meta error 132016. Edit it in Library and resubmit.',
    );
  if (code === 132001)
    return refused(
      'TEMPLATE_NOT_FOUND',
      `Not sent: ${templateName} no longer exists at Meta.`,
      'Meta error 132001. It may have been deleted. Pick another template.',
    );
  if (code !== null && VALUES_INVALID.has(code))
    return refused(
      'TEMPLATE_VALUES_INVALID',
      'Not sent: a value doesn’t fit the template.',
      `Meta error ${code}. Check the values and try again.`,
    );
  if (code === 131026)
    return refused(
      'UNDELIVERABLE',
      'Not delivered: this number can’t receive WhatsApp messages.',
      'Meta error 131026. The number may not be on WhatsApp, or its WhatsApp needs an update.',
    );
  if (code === 131048)
    return refused(
      'MESSAGING_LIMIT',
      'Not sent: Meta is limiting messages from this number.',
      'Meta error 131048. Too many recent messages were blocked or reported. Check the quality rating in WhatsApp Manager.',
    );
  if (code === 131064)
    return refused(
      'MESSAGING_LIMIT',
      'Not sent: Meta has limited new messages from this account.',
      'Meta error 131064. Some templates had the wrong category. The limit lifts on its own after a while.',
    );
  if (code === 131042)
    return refused(
      'PAYMENT_ISSUE',
      'Not sent: there’s a problem with the WhatsApp payment method.',
      'Meta error 131042. Add or fix the payment method in WhatsApp Manager, then try again.',
    );
  if (code === 368 || code === 131031)
    return refused(
      'ACCOUNT_RESTRICTED',
      'Not sent: Meta has restricted this WhatsApp account.',
      `Meta error ${code}. See Account quality in WhatsApp Manager.`,
    );
  if (code !== null && RATE_LIMITED.has(code))
    return {
      code: 'RATE_LIMITED',
      metaCode,
      title: 'Not sent: too many messages right now.',
      detail: `Meta error ${code}. Wait a minute and try again.`,
      httpStatus: 429,
      retryable: true,
    };
  return {
    code: 'PLATFORM_ERROR',
    metaCode,
    title: 'Not sent: WhatsApp refused it.',
    detail: platformDetail(meta),
    httpStatus: 502,
    retryable: true,
  };
}
