import { HttpException, Logger } from '@nestjs/common';
import {
  isMetaGraphError,
  type MetaGraphError,
} from '../../channels/services/meta-graph';
import {
  templateError,
  type TemplateErrorCode,
} from '../whatsapp-template-errors';

/**
 * Maps a failed Graph write (create, edit, delete, library use) to our §5.0
 * template error codes (spec §5.11). Meta's raw text never reaches `message`
 * except through META_REJECTED_REQUEST, which shows Meta's own `error_user_msg`
 * on purpose.
 */

const logger = new Logger('MetaWriteError');

/** A write call that never got an HTTP answer (abort, timeout, dropped connection). */
export class MetaNoAnswerError extends Error {
  constructor(message = 'Meta did not answer', cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'MetaNoAnswerError';
  }
}

/**
 * Meta's subcodes. NAME_EXISTS is proven; the `null`s are filled by live test
 * L2 (spec §5.11). Until then a `null` never matches and the error falls
 * through to META_REJECTED_REQUEST, which still shows Meta's own words.
 */
export const META_SUBCODES = {
  NAME_EXISTS: 2388024,
  NAME_LOCKED: null,
  TEMPLATE_CAP: null,
  CREATE_RATE: null,
  EDIT_QUOTA_DAY: null,
  EDIT_QUOTA_MONTH: null,
} as const;

export interface MappedWriteError {
  code: TemplateErrorCode;
  error: HttpException;
  /** True only for NAME_LOCKED: the caller inserts a `meta_refused` lock. */
  lockName: boolean;
  log: {
    metaCode: number | null;
    subcode: number | null;
    fbtraceId: string | null;
  };
}

export interface MetaWriteContext {
  name: string;
  count?: number | null;
  limit?: number | null;
}

const RATE_LIMIT_CODES = [80008, 4, 17, 613];
const UNAVAILABLE_CODES = [1, 2];

/** `expected` is widened so a still-unknown (`null`) subcode never matches. */
function hasSubcode(err: MetaGraphError, expected: number | null): boolean {
  return expected !== null && err.subcode === expected;
}

interface Rule {
  when: (err: MetaGraphError) => boolean;
  build: (err: MetaGraphError, ctx: MetaWriteContext) => HttpException;
  lockName?: boolean;
}

const UNAVAILABLE = (): HttpException =>
  templateError('META_UNAVAILABLE', { details: { retryable: true } });

/** Walked in order: transport/5xx first, then subcode rules, then code rules. */
const RULES: Array<Rule & { code: TemplateErrorCode }> = [
  {
    code: 'META_UNAVAILABLE',
    when: (e) => e.type === 'NETWORK' || e.httpStatus >= 500,
    build: UNAVAILABLE,
  },
  {
    code: 'NAME_TAKEN',
    when: (e) => hasSubcode(e, META_SUBCODES.NAME_EXISTS),
    build: (_e, ctx) =>
      templateError('NAME_TAKEN', { params: { name: ctx.name } }),
  },
  {
    code: 'NAME_LOCKED',
    lockName: true,
    when: (e) => hasSubcode(e, META_SUBCODES.NAME_LOCKED),
    // The caller owns the unlock date; it is not in Meta's answer.
    build: (_e, ctx) =>
      templateError('NAME_LOCKED', {
        message: `${ctx.name} was deleted recently. Meta keeps the name locked for 30 days.`,
      }),
  },
  {
    code: 'TEMPLATE_LIMIT_REACHED',
    when: (e) => hasSubcode(e, META_SUBCODES.TEMPLATE_CAP),
    build: (_e, ctx) =>
      ctx.count != null && ctx.limit != null
        ? templateError('TEMPLATE_LIMIT_REACHED', {
            params: { count: ctx.count, limit: ctx.limit },
          })
        : templateError('TEMPLATE_LIMIT_REACHED', {
            message:
              'This account has reached Meta’s template limit. Delete some to add more.',
          }),
  },
  {
    code: 'CREATE_RATE_LIMITED',
    when: (e) => hasSubcode(e, META_SUBCODES.CREATE_RATE),
    build: () => templateError('CREATE_RATE_LIMITED'),
  },
  {
    code: 'EDIT_QUOTA_DAY',
    when: (e) => hasSubcode(e, META_SUBCODES.EDIT_QUOTA_DAY),
    build: () =>
      templateError('EDIT_QUOTA_DAY', {
        message:
          'Approved templates can be edited once a day. Try again tomorrow.',
      }),
  },
  {
    code: 'EDIT_QUOTA_MONTH',
    when: (e) => hasSubcode(e, META_SUBCODES.EDIT_QUOTA_MONTH),
    build: () =>
      templateError('EDIT_QUOTA_MONTH', {
        message:
          'Approved templates can be edited 10 times in 30 days. Try again later.',
      }),
  },
  {
    code: 'CREATE_RATE_LIMITED',
    when: (e) => e.code !== null && RATE_LIMIT_CODES.includes(e.code),
    build: () => templateError('CREATE_RATE_LIMITED'),
  },
  {
    code: 'META_TOKEN_INVALID',
    when: (e) => e.code === 190,
    build: () => templateError('META_TOKEN_INVALID'),
  },
  {
    code: 'META_PERMISSION_MISSING',
    when: (e) => e.code === 200 || e.code === 10,
    build: () => templateError('META_PERMISSION_MISSING'),
  },
  {
    code: 'META_UNAVAILABLE',
    when: (e) => e.code !== null && UNAVAILABLE_CODES.includes(e.code),
    build: UNAVAILABLE,
  },
];

function rejected(err: MetaGraphError): HttpException {
  return templateError('META_REJECTED_REQUEST', {
    params: { reason: err.userMessage ?? err.message },
    details: {
      metaCode: err.code,
      metaSubcode: err.subcode,
      metaMessage: err.message,
    },
  });
}

export function mapMetaWriteError(
  err: unknown,
  ctx: MetaWriteContext,
): MappedWriteError {
  const log = {
    metaCode: null,
    subcode: null,
    fbtraceId: null,
  } as MappedWriteError['log'];

  // No Graph envelope at all (no answer, or a plain Error): never echo its text.
  if (!isMetaGraphError(err)) {
    const error = UNAVAILABLE();
    logger.warn(
      `Meta write failed without an answer: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { code: 'META_UNAVAILABLE', error, lockName: false, log };
  }

  log.metaCode = err.code;
  log.subcode = err.subcode;
  log.fbtraceId = err.fbtraceId;

  const rule = RULES.find((r) => r.when(err));
  const code: TemplateErrorCode = rule?.code ?? 'META_REJECTED_REQUEST';
  const error = rule ? rule.build(err, ctx) : rejected(err);
  logger.warn(
    `Meta write refused ${JSON.stringify(log)} -> ${code} (HTTP ${err.httpStatus})`,
  );
  return { code, error, lockName: rule?.lockName === true, log };
}
