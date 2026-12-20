import {
  HttpException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { contactError, guardedDb } from './contact-errors';

describe('contactError', () => {
  it.each([
    ['CONTACT_EXISTS', 409, 'Already in your contacts.'],
    [
      'CONTACT_LIMIT',
      422,
      'You can save up to 10,000 contacts in a workspace.',
    ],
    ['CONTACT_NOT_FOUND', 404, 'This contact no longer exists.'],
    ['IMPORT_NOT_FOUND', 404, 'This import no longer exists.'],
    ['IMPORT_FINISHED', 409, 'This import is already finished.'],
  ] as const)('%s is a %i with its own copy', (code, status, message) => {
    const err = contactError(code);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(status);
    expect(err.getResponse()).toEqual({ statusCode: status, code, message });
  });

  it('carries details only when given', () => {
    const details = { remaining: 3 };
    expect(contactError('CONTACT_LIMIT', details).getResponse()).toEqual({
      statusCode: 422,
      code: 'CONTACT_LIMIT',
      message: 'You can save up to 10,000 contacts in a workspace.',
      details,
    });
  });

  it('keeps the person out of the message', () => {
    const err = contactError('CONTACT_EXISTS', {
      contactId: 'c1',
      name: 'Ali Khan',
      phone: '+923001234567',
      email: 'ali@x.co',
    });
    expect(err.message).toBe('Already in your contacts.');
  });
});

describe('guardedDb', () => {
  const logger = new Logger('spec');
  let errorSpy: jest.SpyInstance<void, [unknown, ...unknown[]]>;
  afterEach(() => errorSpy.mockRestore());
  beforeEach(() => {
    errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  it('returns the value', async () => {
    await expect(
      guardedDb(logger, 'x', 'ws', () => Promise.resolve(7)),
    ).resolves.toBe(7);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('rethrows an HttpException untouched', async () => {
    const boom = contactError('CONTACT_NOT_FOUND');
    await expect(
      guardedDb(logger, 'x', 'ws', () => Promise.reject(boom)),
    ).rejects.toBe(boom);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('turns anything else into a plain 500 and logs name and code only', async () => {
    const err = new Error(
      'insert into contacts (phone) values ($1) -- +923001234567',
      { cause: { code: '23505' } },
    );
    err.name = 'DrizzleQueryError';
    const thrown = await guardedDb(logger, 'Saving a contact', 'ws-1', () =>
      Promise.reject(err),
    ).catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(InternalServerErrorException);
    expect((thrown as Error).message).toBe('Something went wrong. Try again.');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0]?.[0]);
    expect(line).toBe(
      'Saving a contact failed for workspace ws-1 (DrizzleQueryError 23505)',
    );
    expect(line).not.toContain('insert into');
    expect(line).not.toContain('+9230');
  });

  it('logs a non-Error rejection without its value', async () => {
    await guardedDb(logger, 'x', 'ws', () =>
      // A non-Error rejection is the case under test.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      Promise.reject('secret +923001234567'),
    ).catch(() => undefined);
    expect(String(errorSpy.mock.calls[0]?.[0])).toBe(
      'x failed for workspace ws (unknown error)',
    );
  });
});
