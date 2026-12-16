import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  WHATSAPP_COMING_SOON_CODE,
  WHATSAPP_COMING_SOON_MESSAGE,
  WhatsAppLaunch,
  WhatsAppLaunchGuard,
  isWhatsAppOpenFor,
  isWhatsAppOpenForEnv,
  isWhatsAppTester,
  whatsAppComingSoon,
} from './whatsapp-launch';

function launchEnv(env: Record<string, string | undefined>) {
  return new WhatsAppLaunch({
    get: (key: string) => env[key],
  } as unknown as ConfigService);
}

function ctxWithUser(
  email: string | null | undefined,
  extra: Record<string, unknown> = {},
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () =>
        email === undefined ? {} : { user: { email, ...extra } },
    }),
  } as unknown as ExecutionContext;
}

describe('isWhatsAppOpenFor', () => {
  it('open for everyone only on exactly "true"', () => {
    expect(isWhatsAppOpenFor('a@x.com', 'true', undefined)).toBe(true);
    for (const v of ['TRUE', '1', 'yes', ' true', '', undefined])
      expect(isWhatsAppOpenFor('a@x.com', v, undefined)).toBe(false);
  });

  it('a listed tester is open; case and spaces do not matter', () => {
    expect(
      isWhatsAppOpenFor('asad@x.com', undefined, ' Asad@X.com , b@y.com'),
    ).toBe(true);
    expect(isWhatsAppOpenFor(' ASAD@x.com ', undefined, 'asad@x.com')).toBe(
      true,
    );
  });

  it('closed for an unlisted email, an empty list, and no email', () => {
    expect(isWhatsAppOpenFor('c@z.com', undefined, 'asad@x.com')).toBe(false);
    expect(isWhatsAppOpenFor('asad@x.com', undefined, '')).toBe(false);
    expect(isWhatsAppOpenFor(null, undefined, 'asad@x.com')).toBe(false);
    expect(isWhatsAppOpenFor(undefined, undefined, 'asad@x.com')).toBe(false);
  });
});

describe('isWhatsAppTester', () => {
  it('is false for a blank-only list', () => {
    expect(isWhatsAppTester('a@x.com', ' , ')).toBe(false);
  });
});

describe('isWhatsAppOpenForEnv', () => {
  const saved = {
    enabled: process.env.WHATSAPP_ENABLED,
    testers: process.env.WHATSAPP_TESTER_EMAILS,
  };
  afterEach(() => {
    for (const [k, v] of [
      ['WHATSAPP_ENABLED', saved.enabled],
      ['WHATSAPP_TESTER_EMAILS', saved.testers],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('reads process.env on every call', () => {
    delete process.env.WHATSAPP_ENABLED;
    process.env.WHATSAPP_TESTER_EMAILS = 'asad@x.com';
    expect(isWhatsAppOpenForEnv('asad@x.com')).toBe(true);
    expect(isWhatsAppOpenForEnv('c@z.com')).toBe(false);
    process.env.WHATSAPP_ENABLED = 'true';
    expect(isWhatsAppOpenForEnv('c@z.com')).toBe(true);
  });
});

describe('WhatsAppLaunch', () => {
  it('isEnabled is true only for exactly "true"', () => {
    expect(launchEnv({ WHATSAPP_ENABLED: 'true' }).isEnabled()).toBe(true);
    for (const v of [undefined, '', '1', 'TRUE'])
      expect(launchEnv({ WHATSAPP_ENABLED: v }).isEnabled()).toBe(false);
  });

  it('isEnabledFor honours the global switch and the tester list', () => {
    expect(
      launchEnv({ WHATSAPP_ENABLED: 'true' }).isEnabledFor('anyone@x.com'),
    ).toBe(true);
    const l = launchEnv({ WHATSAPP_TESTER_EMAILS: 'asad@x.com' });
    expect(l.isEnabledFor('asad@x.com')).toBe(true);
    expect(l.isEnabledFor('c@z.com')).toBe(false);
  });
});

describe('WhatsAppLaunchGuard', () => {
  const guard = new WhatsAppLaunchGuard(
    launchEnv({ WHATSAPP_TESTER_EMAILS: 'asad@x.com' }),
  );

  function thrown(fn: () => unknown): unknown {
    try {
      fn();
    } catch (e) {
      return e;
    }
    return undefined;
  }

  it('lets a tester through', () => {
    expect(guard.canActivate(ctxWithUser('asad@x.com'))).toBe(true);
  });

  it('refuses others with 403 WHATSAPP_COMING_SOON', () => {
    const err = thrown(() => guard.canActivate(ctxWithUser('c@z.com')));
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toEqual({
      statusCode: 403,
      error: 'Forbidden',
      code: 'WHATSAPP_COMING_SOON',
      message: 'WhatsApp is coming soon.',
    });
  });

  it('refuses a request with no user or no email', () => {
    expect(
      thrown(() => guard.canActivate(ctxWithUser(undefined))),
    ).toBeInstanceOf(ForbiddenException);
    expect(thrown(() => guard.canActivate(ctxWithUser(null)))).toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('has no super-admin bypass', () => {
    const err = thrown(() =>
      guard.canActivate(ctxWithUser('admin@x.com', { role: 'SUPER_ADMIN' })),
    );
    expect(err).toBeInstanceOf(ForbiddenException);
  });

  it('lets everyone through when WHATSAPP_ENABLED is exactly "true"', () => {
    const open = new WhatsAppLaunchGuard(
      launchEnv({ WHATSAPP_ENABLED: 'true' }),
    );
    expect(open.canActivate(ctxWithUser('c@z.com'))).toBe(true);
  });
});

describe('whatsAppComingSoon', () => {
  it('exports the code and message verbatim', () => {
    expect(WHATSAPP_COMING_SOON_CODE).toBe('WHATSAPP_COMING_SOON');
    expect(WHATSAPP_COMING_SOON_MESSAGE).toBe('WhatsApp is coming soon.');
    expect(whatsAppComingSoon().getStatus()).toBe(403);
  });
});
