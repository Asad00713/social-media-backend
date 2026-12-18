import { ConflictException, BadRequestException } from '@nestjs/common';
import {
  WhatsAppOnboardingService,
  WHATSAPP_PIN_REQUIRED,
} from './whatsapp-onboarding.service';
import { WhatsAppApiError, WA_ERROR_PIN_MISMATCH } from './whatsapp.service';
import { isChannelHealthy } from './channel.service';

function makeService(overrides: {
  whatsapp?: Partial<any>;
  channels?: Partial<any>;
  inbox?: Partial<any>;
  queue?: Partial<any>;
} = {}) {
  const whatsapp = {
    exchangeCodeForBusinessToken: jest.fn().mockResolvedValue({ accessToken: 'biz', expiresIn: 5184000 }),
    getGrantedWabaIds: jest.fn().mockResolvedValue(['w1']),
    getWabaPhoneNumbers: jest.fn().mockResolvedValue([
      { id: '111', displayPhoneNumber: '+1 555', verifiedName: 'Acme' },
    ]),
    registerPhoneNumber: jest.fn().mockResolvedValue(undefined),
    subscribeWaba: jest.fn().mockResolvedValue(undefined),
    getPhoneNumberPlatformInfo: jest.fn().mockResolvedValue({ isOnBizApp: false, platformType: null }),
    ...overrides.whatsapp,
  };
  const channels = {
    findChannelsByPlatformAccountAllWorkspaces: jest.fn().mockResolvedValue([]),
    createChannel: jest.fn().mockResolvedValue({ id: 1, accountName: 'Acme' }),
    ...overrides.channels,
  };
  const inbox = {
    assertWorkspaceAccessPublic: jest.fn().mockResolvedValue(undefined),
    ...overrides.inbox,
  };
  const queue = { add: jest.fn().mockResolvedValue({}), ...overrides.queue };
  const service = new WhatsAppOnboardingService(whatsapp as any, channels as any, inbox as any, queue as any);
  return { service, whatsapp, channels, inbox, queue };
}

describe('WhatsAppOnboardingService.completeEmbeddedSignup', () => {
  const input = { code: 'c', wabaId: 'w1', phoneNumberId: '111' };

  it('runs the full happy path and creates the channel', async () => {
    const { service, whatsapp, channels } = makeService();
    const res = await service.completeEmbeddedSignup('ws-A', 'u1', input);
    expect(whatsapp.exchangeCodeForBusinessToken).toHaveBeenCalledWith('c');
    expect(whatsapp.registerPhoneNumber).toHaveBeenCalledWith('biz', '111', '000000');
    expect(whatsapp.subscribeWaba).toHaveBeenCalledWith('biz', 'w1');
    expect(channels.createChannel).toHaveBeenCalledWith(
      'ws-A',
      'u1',
      expect.objectContaining({
        platform: 'whatsapp',
        platformAccountId: '111',
        accessToken: 'biz',
        metadata: expect.objectContaining({ wabaId: 'w1', connectMethod: 'embedded_signup' }),
      }),
    );
    expect(res).toEqual({ id: 1, accountName: 'Acme' });
  });

  it('passes a caller-supplied pin through to register', async () => {
    const { service, whatsapp } = makeService();
    await service.completeEmbeddedSignup('ws-A', 'u1', { ...input, pin: '654321' });
    expect(whatsapp.registerPhoneNumber).toHaveBeenCalledWith('biz', '111', '654321');
  });

  it('rejects when the phone number is already connected in another workspace', async () => {
    const { service, whatsapp } = makeService({
      channels: {
        findChannelsByPlatformAccountAllWorkspaces: jest
          .fn()
          .mockResolvedValue([{ id: 9, workspaceId: 'ws-OTHER' }]),
      },
    });
    await expect(
      service.completeEmbeddedSignup('ws-A', 'u1', input),
    ).rejects.toBeInstanceOf(ConflictException);
    // The guard must short-circuit before any mutating Meta call.
    expect(whatsapp.exchangeCodeForBusinessToken).not.toHaveBeenCalled();
  });

  it('rejects a HEALTHY same-workspace duplicate before any Meta call', async () => {
    const { service, whatsapp } = makeService({
      channels: {
        findChannelsByPlatformAccountAllWorkspaces: jest.fn().mockResolvedValue([
          { id: 9, workspaceId: 'ws-A', connectionStatus: 'connected', isActive: true, tokenExpiresAt: null },
        ]),
      },
    });
    await expect(service.completeEmbeddedSignup('ws-A', 'u1', input)).rejects.toBeInstanceOf(ConflictException);
    expect(whatsapp.exchangeCodeForBusinessToken).not.toHaveBeenCalled();
    expect(whatsapp.registerPhoneNumber).not.toHaveBeenCalled();
    expect(whatsapp.subscribeWaba).not.toHaveBeenCalled();
  });

  it('lets a BROKEN same-workspace channel through so createChannel can reconnect it', async () => {
    const { service, whatsapp, channels } = makeService({
      channels: {
        findChannelsByPlatformAccountAllWorkspaces: jest.fn().mockResolvedValue([
          { id: 9, workspaceId: 'ws-A', connectionStatus: 'disconnected', isActive: false, tokenExpiresAt: null },
        ]),
        createChannel: jest.fn().mockResolvedValue({ id: 9, accountName: 'Acme' }),
      },
    });
    const res = await service.completeEmbeddedSignup('ws-A', 'u1', input);
    expect(whatsapp.exchangeCodeForBusinessToken).toHaveBeenCalled();
    expect(channels.createChannel).toHaveBeenCalled();
    expect(res).toEqual({ id: 9, accountName: 'Acme' });
  });

  it('lets an EXPIRED-token same-workspace channel through (unhealthy)', async () => {
    const { service, channels } = makeService({
      channels: {
        findChannelsByPlatformAccountAllWorkspaces: jest.fn().mockResolvedValue([
          { id: 9, workspaceId: 'ws-A', connectionStatus: 'connected', isActive: true, tokenExpiresAt: new Date(Date.now() - 1000) },
        ]),
        createChannel: jest.fn().mockResolvedValue({ id: 9, accountName: 'Acme' }),
      },
    });
    await service.completeEmbeddedSignup('ws-A', 'u1', input);
    expect(channels.createChannel).toHaveBeenCalled();
  });

  it('surfaces an expired/invalid code as a BadRequest', async () => {
    const { service } = makeService({
      whatsapp: {
        exchangeCodeForBusinessToken: jest.fn().mockRejectedValue(new Error('Invalid code')),
      },
    });
    await expect(
      service.completeEmbeddedSignup('ws-A', 'u1', input),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fails the connect when WABA subscribe fails (blocking, not best-effort)', async () => {
    const { service, channels } = makeService({
      whatsapp: {
        subscribeWaba: jest.fn().mockRejectedValue(new Error('subscribe boom')),
      },
    });
    await expect(
      service.completeEmbeddedSignup('ws-A', 'u1', input),
    ).rejects.toThrow('subscribe boom');
    // No persistence should occur when subscribe fails before createChannel.
    expect(channels.createChannel).not.toHaveBeenCalled();
  });

  it('does not inspect the token when Meta already sent both ids', async () => {
    const { service, whatsapp } = makeService();
    await service.completeEmbeddedSignup('ws-A', 'u1', input);
    expect(whatsapp.getGrantedWabaIds).not.toHaveBeenCalled();
  });

  // Meta's WA_EMBEDDED_SIGNUP postMessage can silently never arrive, and its
  // FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING event omits phone_number_id entirely.
  // The business token is authoritative, so a code on its own must still connect.
  describe('when Meta omits the session ids', () => {
    it('derives both ids from the token and the WABA, and connects', async () => {
      const { service, whatsapp, channels } = makeService();
      await service.completeEmbeddedSignup('ws-A', 'u1', { code: 'c' });

      expect(whatsapp.getGrantedWabaIds).toHaveBeenCalledWith('biz');
      expect(whatsapp.getWabaPhoneNumbers).toHaveBeenCalledWith('biz', 'w1');
      expect(whatsapp.registerPhoneNumber).toHaveBeenCalledWith('biz', '111', '000000');
      expect(whatsapp.subscribeWaba).toHaveBeenCalledWith('biz', 'w1');
      expect(channels.createChannel).toHaveBeenCalledWith(
        'ws-A',
        'u1',
        expect.objectContaining({
          platformAccountId: '111',
          accountName: 'Acme',
          metadata: expect.objectContaining({ wabaId: 'w1' }),
        }),
      );
    });

    it('derives only the phone number when Meta sent the WABA alone', async () => {
      const { service, whatsapp } = makeService();
      await service.completeEmbeddedSignup('ws-A', 'u1', { code: 'c', wabaId: 'w9' });
      expect(whatsapp.getGrantedWabaIds).not.toHaveBeenCalled();
      expect(whatsapp.getWabaPhoneNumbers).toHaveBeenCalledWith('biz', 'w9');
      expect(whatsapp.registerPhoneNumber).toHaveBeenCalledWith('biz', '111', '000000');
    });

    it('takes the most recently onboarded WABA when the token grants several', async () => {
      const { service, whatsapp } = makeService({
        whatsapp: { getGrantedWabaIds: jest.fn().mockResolvedValue(['newest', 'older']) },
      });
      await service.completeEmbeddedSignup('ws-A', 'u1', { code: 'c' });
      expect(whatsapp.getWabaPhoneNumbers).toHaveBeenCalledWith('biz', 'newest');
    });

    it('still enforces the cross-workspace guard on the DERIVED number', async () => {
      const { service, whatsapp } = makeService({
        channels: {
          findChannelsByPlatformAccountAllWorkspaces: jest
            .fn()
            .mockResolvedValue([{ id: 9, workspaceId: 'ws-OTHER' }]),
        },
      });
      await expect(
        service.completeEmbeddedSignup('ws-A', 'u1', { code: 'c' }),
      ).rejects.toBeInstanceOf(ConflictException);
      // The guard must still land ahead of every MUTATING Meta call.
      expect(whatsapp.registerPhoneNumber).not.toHaveBeenCalled();
      expect(whatsapp.subscribeWaba).not.toHaveBeenCalled();
    });

    it('explains the failure when the token granted no WABA at all', async () => {
      const { service, channels } = makeService({
        whatsapp: { getGrantedWabaIds: jest.fn().mockResolvedValue([]) },
      });
      await expect(
        service.completeEmbeddedSignup('ws-A', 'u1', { code: 'c' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(channels.createChannel).not.toHaveBeenCalled();
    });

    it('explains the failure when the WABA has no phone number yet', async () => {
      const { service, channels } = makeService({
        whatsapp: { getWabaPhoneNumbers: jest.fn().mockResolvedValue([]) },
      });
      await expect(
        service.completeEmbeddedSignup('ws-A', 'u1', { code: 'c' }),
      ).rejects.toThrow(/no phone number yet/i);
      expect(channels.createChannel).not.toHaveBeenCalled();
    });

    it('surfaces a failed phone lookup instead of connecting a half-built channel', async () => {
      const { service, channels } = makeService({
        whatsapp: {
          getWabaPhoneNumbers: jest.fn().mockRejectedValue(new Error('graph down')),
        },
      });
      await expect(
        service.completeEmbeddedSignup('ws-A', 'u1', { code: 'c' }),
      ).rejects.toThrow(/graph down/);
      expect(channels.createChannel).not.toHaveBeenCalled();
    });

    // When Meta DID send the id, a cosmetic lookup failure must not block connect.
    it('still connects when the phone lookup fails but Meta sent the id', async () => {
      const { service, channels } = makeService({
        whatsapp: {
          getWabaPhoneNumbers: jest.fn().mockRejectedValue(new Error('graph down')),
        },
      });
      await service.completeEmbeddedSignup('ws-A', 'u1', input);
      expect(channels.createChannel).toHaveBeenCalledWith(
        'ws-A',
        'u1',
        // No verified_name available, so the channel falls back to the number id.
        expect.objectContaining({ accountName: '111', platformAccountId: '111' }),
      );
    });
  });

  // A number with two-step verification on rejects our PIN, and only the customer
  // knows theirs. That is a question to ask — never a 500 to bury.
  describe('two-step verification PIN', () => {
    const rejectsWithPinMismatch = () =>
      jest
        .fn()
        .mockRejectedValue(
          new WhatsAppApiError('Two step verification PIN Mismatch', WA_ERROR_PIN_MISMATCH),
        );

    it('asks for the PIN rather than failing the request outright', async () => {
      const { service, channels } = makeService({
        whatsapp: { registerPhoneNumber: rejectsWithPinMismatch() },
      });
      await expect(
        service.completeEmbeddedSignup('ws-A', 'u1', input),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(channels.createChannel).not.toHaveBeenCalled();
    });

    it('marks the 400 so the client can reveal a PIN field', async () => {
      const { service } = makeService({
        whatsapp: { registerPhoneNumber: rejectsWithPinMismatch() },
      });
      const err: BadRequestException = await service
        .completeEmbeddedSignup('ws-A', 'u1', input)
        .catch((e) => e);
      expect(err.getResponse()).toMatchObject({
        code: WHATSAPP_PIN_REQUIRED,
        message: expect.stringContaining('two-step verification'),
      });
    });

    it('says the PIN was wrong when the caller already supplied one', async () => {
      const { service, whatsapp } = makeService({
        whatsapp: { registerPhoneNumber: rejectsWithPinMismatch() },
      });
      const err: BadRequestException = await service
        .completeEmbeddedSignup('ws-A', 'u1', { ...input, pin: '123456' })
        .catch((e) => e);
      expect(whatsapp.registerPhoneNumber).toHaveBeenCalledWith('biz', '111', '123456');
      expect(err.getResponse()).toMatchObject({
        code: WHATSAPP_PIN_REQUIRED,
        message: expect.stringMatching(/doesn't match/i),
      });
    });

    it('leaves every other register failure alone', async () => {
      const { service } = makeService({
        whatsapp: {
          registerPhoneNumber: jest
            .fn()
            .mockRejectedValue(new WhatsAppApiError('Rate limit hit', 4)),
        },
      });
      await expect(
        service.completeEmbeddedSignup('ws-A', 'u1', input),
      ).rejects.toThrow('Rate limit hit');
    });
  });
});

describe('WhatsAppOnboardingService.completeEmbeddedSignup — Business app number (coexistence)', () => {
  const input = { code: 'c', wabaId: 'w1', phoneNumberId: '111' };

  it('never registers a business_app number, even when a pin was sent, and queues the sync', async () => {
    const { service, whatsapp, channels, queue } = makeService({
      channels: { createChannel: jest.fn().mockResolvedValue({ id: 1, accountName: 'Acme' }) },
    });
    const res = await service.completeEmbeddedSignup('ws-A', 'u1', {
      ...input,
      onboardingType: 'business_app',
      pin: '123456',
    });

    expect(whatsapp.registerPhoneNumber).not.toHaveBeenCalled();
    expect(whatsapp.getPhoneNumberPlatformInfo).not.toHaveBeenCalled();
    expect(whatsapp.subscribeWaba).toHaveBeenCalledWith('biz', 'w1');
    expect(channels.createChannel).toHaveBeenCalledWith(
      'ws-A',
      'u1',
      expect.objectContaining({
        metadata: expect.objectContaining({
          wabaId: 'w1',
          connectMethod: 'embedded_signup',
          onboardingType: 'business_app',
          coexistence: expect.objectContaining({
            stateSync: expect.objectContaining({ status: 'pending' }),
            history: expect.objectContaining({ status: 'pending', progress: 0 }),
          }),
        }),
      }),
    );
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'coexistence-sync',
      { channelId: 1, workspaceId: 'ws-A' },
      expect.objectContaining({
        jobId: expect.stringMatching(/^wa-coex-1-\d+$/),
        attempts: 10,
      }),
    );
    expect(res).toEqual({ id: 1, accountName: 'Acme' });
  });

  it('keys the job id on the same onboardedAt it stores in the state', async () => {
    const { service, channels, queue } = makeService();
    await service.completeEmbeddedSignup('ws-A', 'u1', { ...input, onboardingType: 'business_app' });

    const meta = channels.createChannel.mock.calls[0][2].metadata;
    const onboardedAt = new Date(meta.coexistence.onboardedAt).getTime();
    expect(queue.add.mock.calls[0][2].jobId).toBe(`wa-coex-1-${onboardedAt}`);
  });

  it('resolves the phone number from the WABA when Meta sent none, still without register', async () => {
    const { service, whatsapp, channels, queue } = makeService();
    await service.completeEmbeddedSignup('ws-A', 'u1', {
      code: 'c',
      wabaId: 'w1',
      onboardingType: 'business_app',
    });

    expect(whatsapp.getWabaPhoneNumbers).toHaveBeenCalledWith('biz', 'w1');
    expect(whatsapp.registerPhoneNumber).not.toHaveBeenCalled();
    expect(channels.createChannel).toHaveBeenCalledWith(
      'ws-A',
      'u1',
      expect.objectContaining({ platformAccountId: '111' }),
    );
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('takes the business-app path when no type was sent and Meta says the number is on the app', async () => {
    const { service, whatsapp, queue } = makeService({
      whatsapp: {
        getPhoneNumberPlatformInfo: jest.fn().mockResolvedValue({ isOnBizApp: true, platformType: 'CLOUD_API' }),
      },
    });
    await service.completeEmbeddedSignup('ws-A', 'u1', input);

    expect(whatsapp.getPhoneNumberPlatformInfo).toHaveBeenCalledWith('biz', '111');
    expect(whatsapp.registerPhoneNumber).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('registers the number when no type was sent and Meta says it is not on the app', async () => {
    const { service, whatsapp, queue } = makeService({
      whatsapp: {
        getPhoneNumberPlatformInfo: jest.fn().mockResolvedValue({ isOnBizApp: false, platformType: null }),
      },
    });
    await service.completeEmbeddedSignup('ws-A', 'u1', input);

    expect(whatsapp.registerPhoneNumber).toHaveBeenCalledWith('biz', '111', '000000');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('falls back to today\'s register path when the platform lookup throws, and the connect succeeds', async () => {
    const { service, whatsapp, queue } = makeService({
      whatsapp: {
        getPhoneNumberPlatformInfo: jest.fn().mockRejectedValue(new Error('graph down')),
      },
    });
    const res = await service.completeEmbeddedSignup('ws-A', 'u1', input);

    expect(whatsapp.registerPhoneNumber).toHaveBeenCalledWith('biz', '111', '000000');
    expect(queue.add).not.toHaveBeenCalled();
    expect(res).toEqual({ id: 1, accountName: 'Acme' });
  });

  it('does not ask Meta which kind of number it is when the caller said', async () => {
    const { service, whatsapp } = makeService();
    await service.completeEmbeddedSignup('ws-A', 'u1', { ...input, onboardingType: 'new_number' });

    expect(whatsapp.getPhoneNumberPlatformInfo).not.toHaveBeenCalled();
  });

  it('still returns the channel when the sync job cannot be queued', async () => {
    const { service, queue } = makeService({
      queue: { add: jest.fn().mockRejectedValue(new Error('redis down')) },
    });
    const res = await service.completeEmbeddedSignup('ws-A', 'u1', { ...input, onboardingType: 'business_app' });

    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ id: 1, accountName: 'Acme' });
  });

  it('leaves a new_number alone: registered, tagged, no coexistence state, nothing queued', async () => {
    const { service, whatsapp, channels, queue } = makeService();
    await service.completeEmbeddedSignup('ws-A', 'u1', { ...input, onboardingType: 'new_number' });

    expect(whatsapp.registerPhoneNumber).toHaveBeenCalledWith('biz', '111', '000000');
    const meta = channels.createChannel.mock.calls[0][2].metadata;
    expect(meta.onboardingType).toBe('new_number');
    expect(meta).not.toHaveProperty('coexistence');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('does not queue anything when the connect fails before the channel exists', async () => {
    const { service, queue } = makeService({
      whatsapp: { subscribeWaba: jest.fn().mockRejectedValue(new Error('subscribe boom')) },
    });
    await expect(
      service.completeEmbeddedSignup('ws-A', 'u1', { ...input, onboardingType: 'business_app' }),
    ).rejects.toThrow('subscribe boom');
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('isChannelHealthy', () => {
  it('is true when connected, active, and never expires', () => {
    expect(
      isChannelHealthy({
        connectionStatus: 'connected',
        isActive: true,
        tokenExpiresAt: null,
      }),
    ).toBe(true);
  });

  it('is false when disconnected', () => {
    expect(
      isChannelHealthy({
        connectionStatus: 'disconnected',
        isActive: true,
        tokenExpiresAt: null,
      }),
    ).toBe(false);
  });

  it('is false when inactive', () => {
    expect(
      isChannelHealthy({
        connectionStatus: 'connected',
        isActive: false,
        tokenExpiresAt: null,
      }),
    ).toBe(false);
  });

  it('is false when the token has already expired', () => {
    expect(
      isChannelHealthy({
        connectionStatus: 'connected',
        isActive: true,
        tokenExpiresAt: new Date(Date.now() - 1000),
      }),
    ).toBe(false);
  });

  it('is true when the token expires in the future', () => {
    expect(
      isChannelHealthy({
        connectionStatus: 'connected',
        isActive: true,
        tokenExpiresAt: new Date(Date.now() + 60_000),
      }),
    ).toBe(true);
  });
});
