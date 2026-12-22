import {
  generateInviteCode,
  INVITE_CODE_ALPHABET,
  INVITE_CODE_REGEX,
  InviteLinkService,
} from './invite-link.service';

describe('generateInviteCode', () => {
  const zeros = (n: number) => Buffer.alloc(n, 0);

  it('starts with the first letters of the first two words, lowercased', () => {
    expect(generateInviteCode('Rehman Works', zeros)).toMatch(/^rw-/);
    expect(generateInviteCode('Acme', zeros)).toMatch(/^a-/);
    expect(generateInviteCode('  the  Big   Co ', zeros)).toMatch(/^tb-/);
  });

  it('takes the first ASCII letter or digit of a word', () => {
    expect(generateInviteCode('"Hello" (World)', zeros)).toMatch(/^hw-/);
    expect(generateInviteCode('3 Sisters Bakery', zeros)).toMatch(/^3s-/);
  });

  it('falls back to ws when no word has an ASCII letter or digit', () => {
    expect(generateInviteCode('  ', zeros)).toMatch(/^ws-/);
    expect(generateInviteCode('', zeros)).toMatch(/^ws-/);
    expect(generateInviteCode('!!! ???', zeros)).toMatch(/^ws-/);
    expect(generateInviteCode('\u65e5\u672c', zeros)).toMatch(/^ws-/);
  });

  it('maps ten random bytes onto the Crockford base32 alphabet', () => {
    const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const code = generateInviteCode('Rehman Works', () => bytes);
    expect(code).toBe('rw-0123456789');
    // 31 is the last symbol; the top bits of a byte are dropped, not biased.
    const top = generateInviteCode('Rehman Works', () =>
      Buffer.alloc(10, 0xff),
    );
    expect(top).toBe('rw-zzzzzzzzzz');
  });

  it('asks the random source for exactly the bytes it needs', () => {
    const random = jest.fn((n: number) => Buffer.alloc(n, 7));
    generateInviteCode('Rehman Works', random);
    expect(random).toHaveBeenCalledTimes(1);
    expect(random).toHaveBeenCalledWith(10);
  });

  it('uses the alphabet without I, L, O and U', () => {
    expect(INVITE_CODE_ALPHABET).toBe('0123456789abcdefghjkmnpqrstvwxyz');
    expect(INVITE_CODE_ALPHABET).toHaveLength(32);
  });

  it('1,000 generated codes all match the format and none repeat', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const code = generateInviteCode('Rehman Works');
      expect(code).toMatch(INVITE_CODE_REGEX);
      seen.add(code);
    }
    expect(seen.size).toBe(1000);
  });
});

describe('INVITE_CODE_REGEX', () => {
  it.each(['rw-0123456789', 'a-zzzzzzzzzz', 'ws-0abcdefghj'])(
    'accepts %s',
    (code) => {
      expect(INVITE_CODE_REGEX.test(code)).toBe(true);
    },
  );

  it.each([
    '',
    'rw-012345678', // 9 chars
    'rw-01234567890', // 11 chars
    'rwx-0123456789', // 3 initials
    '-0123456789', // no initials
    'RW-0123456789', // upper case
    'rw-012345678i', // i is not in the alphabet
    'rw-012345678l',
    'rw-012345678o',
    'rw-012345678u',
    'rw_0123456789',
    'rw-0123456789\n',
    'rw-0123456789 ',
  ])('rejects %p', (code) => {
    expect(INVITE_CODE_REGEX.test(code)).toBe(false);
  });
});

describe('InviteLinkService code collisions', () => {
  const collision = () =>
    Object.assign(new Error('Failed query'), { cause: { code: '23505' } });

  function build(returning: jest.Mock) {
    const db = {
      query: {
        workspace: {
          findFirst: jest.fn().mockResolvedValue({ name: 'Rehman Works' }),
        },
      },
      update: jest.fn(() => ({
        set: jest.fn(() => ({ where: jest.fn(() => ({ returning })) })),
      })),
    };
    const links = { frontend: (path: string) => `https://app.test${path}` };
    return new InviteLinkService(
      db as never,
      {} as never,
      {} as never,
      links as never,
      {} as never,
    );
  }

  it('retries once with a new code when the unique index objects', async () => {
    const returning = jest
      .fn()
      .mockRejectedValueOnce(collision())
      .mockResolvedValueOnce([
        { inviteLinkCode: 'rw-0123456789', inviteLinkEnabled: true },
      ]);
    const service = build(returning);

    await expect(service.reset('ws-1')).resolves.toEqual({
      enabled: true,
      url: 'https://app.test/join/rw-0123456789',
    });
    expect(returning).toHaveBeenCalledTimes(2);
  });

  it('gives up after the second collision rather than loop', async () => {
    const returning = jest.fn().mockRejectedValue(collision());
    const service = build(returning);

    await expect(service.reset('ws-1')).rejects.toThrow('Failed query');
    expect(returning).toHaveBeenCalledTimes(2);
  });

  it('does not retry an error that is not a unique violation', async () => {
    const returning = jest.fn().mockRejectedValue(new Error('connection lost'));
    const service = build(returning);

    await expect(service.reset('ws-1')).rejects.toThrow('connection lost');
    expect(returning).toHaveBeenCalledTimes(1);
  });
});

describe('InviteLinkService join onboarding', () => {
  const CODE = 'rw-0123456789';

  function build(
    opts: {
      linkOpen?: boolean;
      ownerId?: string;
      existingMember?: boolean;
      free?: number;
    } = {},
  ) {
    const {
      linkOpen = true,
      ownerId = 'owner-1',
      existingMember = false,
      free = 1,
    } = opts;
    const order: string[] = [];
    const ws = { id: 'ws-1', name: 'Rehman Works', ownerId, timezone: 'UTC' };

    // Answers lockLiveAccount (FOR KEY SHARE) and the locked workspace read.
    const select = jest.fn(() => ({
      from: () => ({
        where: () => ({
          for: (mode: string) =>
            Promise.resolve(mode === 'key share' ? [{ id: 'user-1' }] : [ws]),
        }),
      }),
    }));
    const tx = {
      select,
      execute: jest.fn().mockResolvedValue(undefined),
      query: {
        workspace: {
          findFirst: jest
            .fn()
            .mockResolvedValue(linkOpen ? { id: ws.id } : undefined),
        },
        workspaceInvitation: {
          findFirst: jest
            .fn()
            .mockResolvedValue(existingMember ? { id: 'inv-0' } : undefined),
        },
      },
      delete: () => ({ where: () => Promise.resolve() }),
      insert: () => ({
        values: () => ({
          returning: () =>
            Promise.resolve([
              { id: 'inv-1', role: 'MEMBER', acceptedAt: new Date() },
            ]),
        }),
      }),
    };
    const db = {
      query: {
        users: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'user-1',
            name: 'New Person',
            email: 'new@example.test',
          }),
        },
      },
      transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
        const result = await fn(tx);
        order.push('commit');
        return result;
      },
    };
    const members = {
      freeSeats: jest.fn().mockResolvedValue(free),
      notifyInviterOfAcceptance: jest.fn(() => {
        order.push('notify');
        return Promise.resolve();
      }),
    };
    const usersService = {
      markOnboardingCompleted: jest.fn(() => {
        order.push('onboarded');
        return Promise.resolve();
      }),
    };
    const service = new InviteLinkService(
      db as never,
      { incrementMemberCount: jest.fn() } as never,
      members as never,
      {} as never,
      usersService as never,
    );
    return { service, usersService, order };
  }

  it('marks the joiner onboarded, after the join commits', async () => {
    const { service, usersService, order } = build();

    await expect(service.join(CODE, 'user-1')).resolves.toEqual({
      workspaceId: 'ws-1',
    });
    expect(usersService.markOnboardingCompleted).toHaveBeenCalledTimes(1);
    expect(usersService.markOnboardingCompleted).toHaveBeenCalledWith('user-1');
    expect(order).toEqual(['commit', 'onboarded', 'notify']);
  });

  it('still succeeds when the stamp fails: the join is committed', async () => {
    const { service, usersService, order } = build();
    usersService.markOnboardingCompleted.mockRejectedValue(new Error('down'));

    await expect(service.join(CODE, 'user-1')).resolves.toEqual({
      workspaceId: 'ws-1',
    });
    expect(usersService.markOnboardingCompleted).toHaveBeenCalledWith('user-1');
    expect(order).toEqual(['commit', 'notify']);
  });

  it.each([
    ['a link that is off, reset or unknown', { linkOpen: false }],
    ['the owner', { ownerId: 'user-1' }],
    ['an existing member', { existingMember: true }],
    ['a full workspace', { free: 0 }],
  ])('does not mark onboarding for %s', async (_case, opts) => {
    const { service, usersService } = build(opts);

    await expect(service.join(CODE, 'user-1')).rejects.toThrow();
    expect(usersService.markOnboardingCompleted).not.toHaveBeenCalled();
  });
});
