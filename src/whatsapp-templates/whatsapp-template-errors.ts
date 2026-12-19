import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ExceptionFilter,
  HttpException,
} from '@nestjs/common';
import type { Response } from 'express';
import type { TemplateIssue } from './types/template-api.types';

/**
 * The error envelope of every WhatsApp-template route (spec 5.0):
 * `{ statusCode, code, message, details? }`. `message` is user-facing plain
 * words; Meta's raw text goes to logs and `details.metaMessage` only.
 */

/** Every spec 5.0 code, plus the BE-3 send gate and test-send limit, and the
 *  opt-in a first template to a new contact needs. */
export type TemplateErrorCode =
  | 'TEMPLATE_NOT_FOUND'
  | 'WABA_NOT_FOUND'
  | 'NO_ACTIVE_CHANNEL'
  | 'NOT_A_DRAFT'
  | 'DRAFT_CHANGED'
  | 'VALIDATION_FAILED'
  | 'NAME_TAKEN'
  | 'NAME_LOCKED'
  | 'NOT_EDITABLE'
  | 'EDIT_QUOTA_DAY'
  | 'EDIT_QUOTA_MONTH'
  | 'TEMPLATE_LIMIT_REACHED'
  | 'CREATE_RATE_LIMITED'
  | 'DISABLED_UNDELETABLE'
  | 'MEDIA_TYPE_NOT_ALLOWED'
  | 'MEDIA_TOO_LARGE'
  | 'HEADER_UPLOAD_FAILED'
  | 'META_PERMISSION_MISSING'
  | 'META_TOKEN_INVALID'
  | 'META_UNAVAILABLE'
  | 'META_REJECTED_REQUEST'
  | 'TEMPLATE_NOT_SENDABLE'
  | 'RATE_LIMITED'
  | 'CONSENT_REQUIRED'
  | 'CHAT_ALREADY_STARTED';

/** Placeholders: {name} {date} {time} {count} {limit} {file} {TYPE} {size}
 *  (and {reason} for META_REJECTED_REQUEST), filled by `templateError`. */
export const TEMPLATE_ERRORS: Record<
  TemplateErrorCode,
  { status: number; message: string }
> = {
  TEMPLATE_NOT_FOUND: {
    status: 404,
    message: 'This template no longer exists.',
  },
  WABA_NOT_FOUND: {
    status: 404,
    message:
      'This WhatsApp Business account isn’t connected to this workspace.',
  },
  NO_ACTIVE_CHANNEL: {
    status: 409,
    message: 'Reconnect a WhatsApp number in this business account first.',
  },
  NOT_A_DRAFT: { status: 409, message: 'Only drafts can be changed this way.' },
  DRAFT_CHANGED: {
    status: 409,
    message: 'Someone else changed this draft. Reload to see their version.',
  },
  VALIDATION_FAILED: {
    status: 422,
    message: 'Fix the marked fields, then try again.',
  },
  NAME_TAKEN: {
    status: 409,
    message: '{name} already exists. Add a language to it instead.',
  },
  NAME_LOCKED: {
    status: 409,
    message:
      '{name} was deleted recently. Meta keeps the name locked until {date}.',
  },
  NOT_EDITABLE: { status: 409, message: 'Can’t edit while Meta reviews it.' },
  EDIT_QUOTA_DAY: {
    status: 429,
    message:
      'Approved templates can be edited once a day. Try again after {time}.',
  },
  EDIT_QUOTA_MONTH: {
    status: 429,
    message:
      'Approved templates can be edited 10 times in 30 days. Try again after {date}.',
  },
  TEMPLATE_LIMIT_REACHED: {
    status: 409,
    message:
      'This account has {count} of {limit} templates, Meta’s limit. Delete some to add more.',
  },
  CREATE_RATE_LIMITED: {
    status: 429,
    message:
      'Meta allows 100 new templates an hour per account. Try again in a few minutes.',
  },
  DISABLED_UNDELETABLE: {
    status: 409,
    message: 'Meta doesn’t allow deleting a disabled template.',
  },
  MEDIA_TYPE_NOT_ALLOWED: {
    status: 422,
    message: '{file} can’t be used: it’s a {TYPE} file.',
  },
  MEDIA_TOO_LARGE: {
    status: 422,
    message: '{file} can’t be used: it’s {size}.',
  },
  HEADER_UPLOAD_FAILED: {
    status: 502,
    message:
      'We couldn’t send the sample file to Meta. Try again, or pick another file.',
  },
  META_PERMISSION_MISSING: {
    status: 403,
    message:
      'This WhatsApp connection can’t manage templates. Reconnect it and allow template management.',
  },
  META_TOKEN_INVALID: {
    status: 409,
    message: 'WhatsApp needs to be reconnected.',
  },
  META_UNAVAILABLE: {
    status: 503,
    message: 'Couldn’t reach Meta. Try again in a moment.',
  },
  META_REJECTED_REQUEST: {
    status: 422,
    message: 'Meta didn’t accept this template: {reason}',
  },
  // NEW (BE-3): sending is only for active templates.
  TEMPLATE_NOT_SENDABLE: {
    status: 409,
    message: 'Only active templates can be sent.',
  },
  // NEW (BE-3): the test-send limit, 10 per user per hour (spec 5.10).
  RATE_LIMITED: {
    status: 429,
    message: 'You can send 10 tests an hour. Try again later.',
  },
  // NEW (New message): a first template to a new contact needs their opt-in.
  CONSENT_REQUIRED: {
    status: 422,
    message: 'Confirm this person agreed to get WhatsApp messages from you.',
  },
  // NEW (New message): someone else's first template to this number won the
  // send lock first, so this one would be a second billed message.
  CHAT_ALREADY_STARTED: {
    status: 409,
    message: 'A teammate just messaged this person. Open the chat.',
  },
};

export interface TemplateErrorBody {
  statusCode: number;
  code: TemplateErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

function fill(
  message: string,
  params: Record<string, string | number> | undefined,
): string {
  // META_REJECTED_REQUEST without Meta's own text: drop the dangling tail
  // rather than show "{reason}" to a customer.
  const base =
    params && 'reason' in params ? message : message.replace(': {reason}', '');
  if (!params) return base;
  return base.replace(/\{(\w+)\}/g, (whole, key: string) =>
    key in params ? String(params[key]) : whole,
  );
}

/** Build the typed exception. `opts.message` replaces the table's copy
 *  (used only where a frame supplies its own). */
export function templateError(
  code: TemplateErrorCode,
  opts: {
    params?: Record<string, string | number>;
    details?: Record<string, unknown>;
    message?: string;
  } = {},
): HttpException {
  const entry = TEMPLATE_ERRORS[code];
  const body: TemplateErrorBody = {
    statusCode: entry.status,
    code,
    message: opts.message ?? fill(entry.message, opts.params),
  };
  if (opts.details) body.details = opts.details;
  return new HttpException(body, entry.status);
}

/** 422 VALIDATION_FAILED carrying every failed rule. */
export function validationFailed(issues: TemplateIssue[]): HttpException {
  return templateError('VALIDATION_FAILED', { details: { issues } });
}

/**
 * ValidationPipe throws a 400 whose `message` is an array of class-validator
 * sentences. On these routes that is a 422 VALIDATION_FAILED, so the frontend
 * has one error shape to read. Any other 400 passes through untouched.
 */
@Catch(BadRequestException)
export class TemplateValidationFilter implements ExceptionFilter<BadRequestException> {
  catch(exception: BadRequestException, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const body = exception.getResponse();
    const messages =
      typeof body === 'object' && body !== null
        ? (body as { message?: unknown }).message
        : undefined;
    if (Array.isArray(messages)) {
      const issues: TemplateIssue[] = messages.map((m) => ({
        path: '',
        rule: 'shape',
        message: String(m),
      }));
      const failed = validationFailed(issues);
      response.status(failed.getStatus()).json(failed.getResponse());
      return;
    }
    response
      .status(exception.getStatus())
      .json(
        typeof body === 'string'
          ? { statusCode: exception.getStatus(), message: body }
          : body,
      );
  }
}
