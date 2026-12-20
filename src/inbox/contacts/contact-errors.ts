// Hand-rolled on purpose (no package applies): these are our own contact error
// codes and copy. The envelope is the one templateError builds, so the
// frontend reads one error shape; no name, phone or email ever goes in a message.

import {
  HttpException,
  InternalServerErrorException,
  type Logger,
} from '@nestjs/common';

export type ContactErrorCode =
  | 'CONTACT_EXISTS'
  | 'CONTACT_LIMIT'
  | 'CONTACT_NOT_FOUND'
  | 'IMPORT_NOT_FOUND'
  | 'IMPORT_FINISHED';

const CONTACT_ERRORS: Record<
  ContactErrorCode,
  { status: number; message: string }
> = {
  CONTACT_EXISTS: { status: 409, message: 'Already in your contacts.' },
  CONTACT_LIMIT: {
    status: 422,
    message: 'You can save up to 10,000 contacts in a workspace.',
  },
  CONTACT_NOT_FOUND: { status: 404, message: 'This contact no longer exists.' },
  IMPORT_NOT_FOUND: { status: 404, message: 'This import no longer exists.' },
  IMPORT_FINISHED: { status: 409, message: 'This import is already finished.' },
};

export interface ContactErrorBody {
  statusCode: number;
  code: ContactErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * The typed exception. `details` is where a person's data may go (only on
 * CONTACT_EXISTS); `message` is fixed copy, because AllExceptionsFilter stores
 * every 4xx/5xx message in error_logs.
 */
export function contactError(
  code: ContactErrorCode,
  details?: Record<string, unknown>,
): HttpException {
  const entry = CONTACT_ERRORS[code];
  const body: ContactErrorBody = {
    statusCode: entry.status,
    code,
    message: entry.message,
  };
  if (details) body.details = details;
  return new HttpException(body, entry.status);
}

/** An error's name and database code: never its text, which carries the query parameters. */
export const errName = (err: unknown): string => {
  if (!(err instanceof Error)) return 'unknown error';
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? `${err.name} ${code}` : err.name;
};

/**
 * Runs `fn`; an unexpected failure is logged with the workspace id only and
 * becomes a plain 500, so no phone or email (a query parameter) leaves in its
 * text. An HttpException is ours and passes through.
 */
export async function guardedDb<T>(
  logger: Logger,
  what: string,
  workspaceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpException) throw err;
    logger.error(
      `${what} failed for workspace ${workspaceId} (${errName(err)})`,
    );
    throw new InternalServerErrorException('Something went wrong. Try again.');
  }
}
