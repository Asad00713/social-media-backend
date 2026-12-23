import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  CampaignsLaunchGuard,
  isCampaignsOpenFor,
  isCampaignsOpenForEnv,
} from './campaigns-launch';
import { CampaignAnalyticsController } from './analytics/campaign-analytics.controller';
import { CampaignsController } from './campaigns.controller';
import { EvergreenController } from './evergreen.controller';

const saved = {
  CAMPAIGNS_ENABLED: process.env.CAMPAIGNS_ENABLED,
  CAMPAIGNS_TESTER_EMAILS: process.env.CAMPAIGNS_TESTER_EMAILS,
};

beforeEach(() => {
  delete process.env.CAMPAIGNS_ENABLED;
  delete process.env.CAMPAIGNS_TESTER_EMAILS;
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function ctxWithUser(user: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe('isCampaignsOpenFor', () => {
  it('opens for everyone only on exactly "true"', () => {
    expect(isCampaignsOpenFor('a@x.com', 'true', undefined)).toBe(true);
    for (const value of ['TRUE', '1', 'yes', ' true', '', undefined]) {
      expect(isCampaignsOpenFor('a@x.com', value, undefined)).toBe(false);
    }
  });

  it('opens for a listed tester; case and spaces do not matter', () => {
    const list = ' Tester@X.com , b@y.com';
    expect(isCampaignsOpenFor('tester@x.com', undefined, list)).toBe(true);
    expect(isCampaignsOpenFor(' TESTER@x.com ', undefined, list)).toBe(true);
  });

  it('stays closed for an unlisted email, an empty list and no email', () => {
    expect(isCampaignsOpenFor('c@z.com', undefined, 'a@x.com')).toBe(false);
    expect(isCampaignsOpenFor('a@x.com', undefined, ' , ')).toBe(false);
    expect(isCampaignsOpenFor('', undefined, '')).toBe(false);
    expect(isCampaignsOpenFor(null, undefined, 'a@x.com')).toBe(false);
  });
});

describe('CampaignsLaunchGuard', () => {
  const guard = new CampaignsLaunchGuard();

  function refusal(user: unknown): unknown {
    try {
      guard.canActivate(ctxWithUser(user));
    } catch (error) {
      return error;
    }
    return undefined;
  }

  it('reads the env on every request', () => {
    expect(isCampaignsOpenForEnv('a@x.com')).toBe(false);
    process.env.CAMPAIGNS_TESTER_EMAILS = 'a@x.com';
    expect(guard.canActivate(ctxWithUser({ email: 'a@x.com' }))).toBe(true);
    process.env.CAMPAIGNS_TESTER_EMAILS = '';
    process.env.CAMPAIGNS_ENABLED = 'true';
    expect(guard.canActivate(ctxWithUser({ email: 'c@z.com' }))).toBe(true);
  });

  it('refuses everyone else with 403 CAMPAIGNS_COMING_SOON', () => {
    process.env.CAMPAIGNS_TESTER_EMAILS = 'a@x.com';
    for (const user of [
      { email: 'c@z.com' },
      { email: 'admin@x.com', role: 'SUPER_ADMIN' },
      { email: null },
      undefined,
    ]) {
      const error = refusal(user);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toEqual({
        statusCode: 403,
        error: 'Forbidden',
        code: 'CAMPAIGNS_COMING_SOON',
        message: 'Campaigns is coming soon.',
      });
    }
  });
});

describe('the campaigns controllers sit behind the gate', () => {
  it.each([
    ['CampaignAnalyticsController', CampaignAnalyticsController],
    ['CampaignsController', CampaignsController],
    ['EvergreenController', EvergreenController],
  ])('%s: class-level, right after JwtAuthGuard', (_name, controller) => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      controller,
    ) as unknown[];
    expect(guards.slice(0, 2)).toEqual([JwtAuthGuard, CampaignsLaunchGuard]);
  });
});
