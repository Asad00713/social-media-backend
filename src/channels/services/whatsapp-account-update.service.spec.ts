/* eslint-disable @typescript-eslint/require-await -- in-memory fakes of async service methods */
import { Logger } from '@nestjs/common';
import type { ChannelService } from './channel.service';
import type { ChannelHealthNotifier } from './channel-health-notifier.service';
import type { CoexistenceStateRepository } from '../coexistence/coexistence-state.repository';
import {
  WhatsAppAccountUpdateService,
  disconnectCopy,
} from './whatsapp-account-update.service';

// Nothing here may reach Meta: both fetches are stubbed and counted.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec')) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

const WABA = '102290129340398';

/** meta-spec section 3: PARTNER_REMOVED for 14 days of inactivity. */
const partnerRemoved = (wabaId = WABA) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: wabaId,
      time: 1700000000,
      changes: [
        {
          field: 'account_update',
          value: {
            event: 'PARTNER_REMOVED',
            waba_info: {
              waba_id: wabaId,
              owner_business_id: 'OB',
              partner_app_id: 'PA',
            },
            disconnection_info: {
              reason: 'PRIMARY_INACTIVITY',
              initiated_by: 'SYSTEM',
            },
          },
        },
      ],
    },
  ],
});

const accountUpdate = (value: Record<string, unknown>, entryId = WABA) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: entryId,
      time: 1700000000,
      changes: [{ field: 'account_update', value }],
    },
  ],
});

describe('disconnectCopy', () => {
  it.each([
    [
      'PARTNER_REMOVED',
      'PRIMARY_INACTIVITY',
      'The WhatsApp Business app on your phone was inactive for 14 days, so it was disconnected.',
    ],
    [
      'PARTNER_REMOVED',
      'COMPANION_INACTIVITY',
      'A linked device was inactive for 30 days, so WhatsApp disconnected it.',
    ],
    [
      'PARTNER_REMOVED',
      'BUSINESS_DOWNGRADE',
      'This number moved to personal WhatsApp, so it was disconnected.',
    ],
    [
      'PARTNER_REMOVED',
      'CHANGE_NUMBER',
      'This number was changed in the WhatsApp Business app, so it was disconnected.',
    ],
    [
      'PARTNER_REMOVED',
      'USER_RE_REGISTERED',
      'This number was set up on a new phone, so it was disconnected.',
    ],
    [
      'ACCOUNT_OFFBOARDED',
      null,
      'This number was set up on a new phone, so it was disconnected.',
    ],
    [
      'PARTNER_REMOVED',
      'ACCOUNT_DISCONNECTED',
      'WhatsApp disconnected this number from the Business Platform.',
    ],
    [
      'PARTNER_REMOVED',
      null,
      'This number was disconnected in the WhatsApp Business app.',
    ],
    [
      'PARTNER_REMOVED',
      'SOMETHING_NEW',
      'This number was disconnected in the WhatsApp Business app.',
    ],
  ])('%s + %s', (event, reason, copy) => {
    expect(disconnectCopy(event, reason)).toBe(copy);
  });
});

describe('WhatsAppAccountUpdateService', () => {
  let channels: { findLiveWhatsAppChannelsByWabaId: jest.Mock };
  let health: { markExpired: jest.Mock };
  let coexistence: { recordDisconnection: jest.Mock };
  let service: WhatsAppAccountUpdateService;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    channels = {
      findLiveWhatsAppChannelsByWabaId: jest.fn(async (waba: string) =>
        waba === WABA
          ? [
              { id: 7, workspaceId: 'ws-1' },
              { id: 8, workspaceId: 'ws-2' },
            ]
          : [],
      ),
    };
    health = { markExpired: jest.fn().mockResolvedValue(undefined) };
    coexistence = {
      recordDisconnection: jest.fn().mockResolvedValue(undefined),
    };
    service = new WhatsAppAccountUpdateService(
      channels as unknown as ChannelService,
      health as unknown as ChannelHealthNotifier,
      coexistence as unknown as CoexistenceStateRepository,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('PARTNER_REMOVED expires every live channel on the WABA with the reason', async () => {
    await service.apply(partnerRemoved());

    expect(channels.findLiveWhatsAppChannelsByWabaId).toHaveBeenCalledWith(
      WABA,
    );
    expect(health.markExpired).toHaveBeenCalledTimes(2);
    for (const id of [7, 8]) {
      expect(health.markExpired).toHaveBeenCalledWith(id, {
        lastError:
          'The WhatsApp Business app on your phone was inactive for 14 days, so it was disconnected.',
        lastErrorAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date,
      });
      expect(coexistence.recordDisconnection).toHaveBeenCalledWith(id, {
        event: 'PARTNER_REMOVED',
        reason: 'PRIMARY_INACTIVITY',
        initiatedBy: 'SYSTEM',
        at: new Date(1700000000 * 1000).toISOString(),
      });
    }
  });

  it('ACCOUNT_OFFBOARDED takes the WABA from entry.id and says new phone', async () => {
    await service.apply(accountUpdate({ event: 'ACCOUNT_OFFBOARDED' }));

    expect(channels.findLiveWhatsAppChannelsByWabaId).toHaveBeenCalledWith(
      WABA,
    );
    expect(health.markExpired).toHaveBeenCalledTimes(2);
    expect(health.markExpired).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        lastError:
          'This number was set up on a new phone, so it was disconnected.',
      }),
    );
    expect(coexistence.recordDisconnection).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        event: 'ACCOUNT_OFFBOARDED',
        reason: null,
      }),
    );
  });

  it('an unknown WABA writes nothing', async () => {
    await service.apply(partnerRemoved('999'));
    expect(health.markExpired).not.toHaveBeenCalled();
    expect(coexistence.recordDisconnection).not.toHaveBeenCalled();
  });

  it('a PARTNER_REMOVED with only entry.id expires the channels of that WABA', async () => {
    await service.apply(
      accountUpdate({
        event: 'PARTNER_REMOVED',
        disconnection_info: { reason: 'PRIMARY_INACTIVITY' },
      }),
    );
    expect(channels.findLiveWhatsAppChannelsByWabaId).toHaveBeenCalledWith(
      WABA,
    );
    expect(health.markExpired).toHaveBeenCalledTimes(2);
    expect(coexistence.recordDisconnection).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        event: 'PARTNER_REMOVED',
        reason: 'PRIMARY_INACTIVITY',
      }),
    );
  });

  it('a PARTNER_REMOVED with only an entry.id that is not ours writes nothing', async () => {
    await service.apply(accountUpdate({ event: 'PARTNER_REMOVED' }, '999'));
    expect(channels.findLiveWhatsAppChannelsByWabaId).toHaveBeenCalledWith(
      '999',
    );
    expect(health.markExpired).not.toHaveBeenCalled();
  });

  it('a PARTNER_REMOVED without any WABA id is skipped', async () => {
    await service.apply(accountUpdate({ event: 'PARTNER_REMOVED' }, ''));
    expect(channels.findLiveWhatsAppChannelsByWabaId).not.toHaveBeenCalled();
    expect(health.markExpired).not.toHaveBeenCalled();
  });

  it.each(['PARTNER_ADDED', 'ACCOUNT_RECONNECTED', 'SOMETHING_NEW'])(
    '%s is only logged',
    async (event) => {
      await service.apply(
        accountUpdate({ event, waba_info: { waba_id: WABA } }),
      );
      expect(channels.findLiveWhatsAppChannelsByWabaId).not.toHaveBeenCalled();
      expect(health.markExpired).not.toHaveBeenCalled();
      expect(coexistence.recordDisconnection).not.toHaveBeenCalled();
    },
  );

  it('ignores changes of other fields and junk payloads', async () => {
    await service.apply({ object: 'page', entry: [] });
    await service.apply(null);
    await service.apply({
      object: 'whatsapp_business_account',
      entry: [{ id: WABA, changes: [{ field: 'messages', value: {} }] }],
    });
    expect(health.markExpired).not.toHaveBeenCalled();
  });

  it('a failing write rejects, so the job retries', async () => {
    health.markExpired.mockRejectedValue(new Error('db down'));
    await expect(service.apply(partnerRemoved())).rejects.toThrow('db down');
  });

  it('never reaches the network', async () => {
    await service.apply(partnerRemoved());
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
