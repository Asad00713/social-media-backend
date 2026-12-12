import {
  AI_LOG_PLATFORM_MAX,
  AiTokenService,
  logPlatform,
} from './ai-token.service';

/**
 * `ai_usage_log.platform` is varchar(30), and the log row is written AFTER
 * the credits are deducted: a value that overflows it throws there, so the
 * person is charged and gets a 500. First-week logs `platforms.join(',')`
 * and SuggestReplyDto.platform is unbounded, so the guard lives at the one
 * place every caller passes through.
 */
describe('logPlatform', () => {
  it('keeps an ordinary platform as it is', () => {
    expect(logPlatform('instagram')).toBe('instagram');
  });

  it("logs a list of platforms as 'multi'", () => {
    expect(logPlatform('twitter,linkedin,facebook,instagram')).toBe('multi');
    expect(logPlatform('twitter,')).toBe('multi');
  });

  it('cuts anything longer to the column width', () => {
    const long = 'x'.repeat(200);
    expect(logPlatform(long)).toHaveLength(AI_LOG_PLATFORM_MAX);
    expect(AI_LOG_PLATFORM_MAX).toBe(30);
  });

  it('counts the column the way Postgres does: by characters, not UTF-16 units', () => {
    const emoji = '😀'.repeat(40);
    expect([...logPlatform(emoji)!]).toHaveLength(30);
  });

  it('leaves no platform as none', () => {
    expect(logPlatform(undefined)).toBeUndefined();
    expect(logPlatform('   ')).toBeUndefined();
  });
});

describe('AiTokenService.logUsage', () => {
  function service() {
    const values = jest.fn().mockResolvedValue(undefined);
    const db = { insert: jest.fn(() => ({ values })) };
    return {
      svc: new AiTokenService(db as never, { emit: jest.fn() } as never),
      values,
    };
  }

  it('writes a joined platform list as multi, so the insert cannot overflow', async () => {
    const { svc, values } = service();
    await svc.logUsage({
      workspaceId: 'ws',
      userId: 'u',
      operation: 'first_week_draft',
      tokensUsed: 5,
      platform: 'twitter,linkedin,facebook,instagram,threads',
      success: true,
    });
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'multi' }),
    );
  });

  it('writes an unbounded platform string cut to 30', async () => {
    const { svc, values } = service();
    await svc.logUsage({
      workspaceId: 'ws',
      userId: 'u',
      operation: 'suggest_reply',
      tokensUsed: 5,
      platform: 'p'.repeat(500),
      success: true,
    });
    const [[row]] = values.mock.calls as [[{ platform: string }]];
    expect(row.platform).toHaveLength(30);
  });
});
