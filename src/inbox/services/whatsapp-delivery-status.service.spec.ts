// Delivery receipts (BE-3 task 6): the service is pure orchestration over the
// repository, so the repository is mocked here and its SQL is proved by
// delivery-status.repository.db.spec.ts. No request can leave this spec; both
// fetches are stubbed all the same.
import { Logger } from '@nestjs/common';

jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

jest.mock('../repositories/delivery-status.repository');

import type { ParsedWhatsAppStatus } from '../../channels/services/whatsapp-webhook.util';
import {
  applyDelivery,
  contactFirstName,
  conversationIdOf,
  readFailureContext,
  templatePausedUntil,
  workspaceZone,
} from '../repositories/delivery-status.repository';
import { WhatsAppDeliveryStatusService } from './whatsapp-delivery-status.service';

const apply = applyDelivery as jest.Mock;
const failureContext = readFailureContext as jest.Mock;
const firstName = contactFirstName as jest.Mock;
const conversationId = conversationIdOf as jest.Mock;
const pausedUntil = templatePausedUntil as jest.Mock;
const zone = workspaceZone as jest.Mock;

const DB = { marker: 'db' };
const WS = 'ws-1';
const CONV = 'conv-1';
const AT = new Date('2026-12-16T10:00:00.000Z');
const CHANNEL = { id: 7, workspaceId: WS };

const status = (
  over: Partial<ParsedWhatsAppStatus> = {},
): ParsedWhatsAppStatus => ({
  phoneNumberId: '1010',
  messageId: 'wamid.A',
  status: 'delivered',
  timestamp: AT,
  recipientId: '15550177',
  errors: [],
  ...over,
});

function build() {
  const inbox = {
    findChannelByPlatformAccount: jest.fn().mockResolvedValue(CHANNEL),
  };
  const realtime = {
    conversationChanged: jest.fn(),
    timelineAppended: jest.fn(),
  };
  const service = new WhatsAppDeliveryStatusService(
    inbox as never,
    realtime as never,
    DB as never,
  );
  return { service, inbox, realtime };
}

beforeEach(() => {
  jest.resetAllMocks();
  apply.mockResolvedValue({
    id: 'item-1',
    workspaceId: WS,
    threadKey: '7:1010:15550177',
  });
  conversationId.mockResolvedValue(CONV);
  failureContext.mockResolvedValue({
    workspaceId: WS,
    conversationId: '1010:15550177',
    template: {
      templateId: 'tpl-1',
      name: 'order_update',
      category: 'UTILITY',
    },
  });
  firstName.mockResolvedValue('Asad');
  pausedUntil.mockResolvedValue(null);
  zone.mockResolvedValue('UTC');
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('fetch is stubbed'));
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('WhatsAppDeliveryStatusService.apply', () => {
  it('resolves the channel by phone number id and writes the delivery', async () => {
    const { service, inbox } = build();
    await service.apply([status({ status: 'read' })]);
    expect(inbox.findChannelByPlatformAccount).toHaveBeenCalledWith(
      'whatsapp',
      '1010',
    );
    expect(apply).toHaveBeenCalledWith(DB, {
      channelId: 7,
      messageId: 'wamid.A',
      delivery: { state: 'read', at: AT.toISOString(), error: null },
    });
  });

  it('tells the realtime service about the conversation, both ways, once per changed row', async () => {
    const { service, realtime } = build();
    await service.apply([status()]);
    expect(conversationId).toHaveBeenCalledWith(DB, {
      workspaceId: WS,
      threadKey: '7:1010:15550177',
    });
    expect(realtime.conversationChanged).toHaveBeenCalledTimes(1);
    expect(realtime.conversationChanged).toHaveBeenCalledWith(WS, CONV);
    // entry-less: an open thread refetches its timeline on this event only.
    expect(realtime.timelineAppended).toHaveBeenCalledTimes(1);
    expect(realtime.timelineAppended).toHaveBeenCalledWith(
      WS,
      CONV,
      null,
      null,
    );
  });

  it('emits nothing when the receipt changed nothing (stale, duplicate or unknown wamid)', async () => {
    apply.mockResolvedValue(null);
    const { service, realtime } = build();
    await expect(service.apply([status()])).resolves.toBeUndefined();
    expect(conversationId).not.toHaveBeenCalled();
    expect(realtime.conversationChanged).not.toHaveBeenCalled();
    expect(realtime.timelineAppended).not.toHaveBeenCalled();
  });

  it('emits nothing when the thread has no conversation row yet', async () => {
    conversationId.mockResolvedValue(null);
    const { service, realtime } = build();
    await service.apply([status()]);
    expect(realtime.conversationChanged).not.toHaveBeenCalled();
    expect(realtime.timelineAppended).not.toHaveBeenCalled();
  });

  it('an unknown phone number id makes no database call', async () => {
    const { service, inbox, realtime } = build();
    inbox.findChannelByPlatformAccount.mockResolvedValue(undefined);
    await service.apply([status({ status: 'failed' })]);
    expect(apply).not.toHaveBeenCalled();
    expect(failureContext).not.toHaveBeenCalled();
    expect(conversationId).not.toHaveBeenCalled();
    expect(realtime.conversationChanged).not.toHaveBeenCalled();
  });

  it('one status throwing does not stop the next, and never throws out', async () => {
    const { service, realtime } = build();
    apply.mockRejectedValueOnce(new Error('db blip'));
    await expect(
      service.apply([
        status({ messageId: 'wamid.1' }),
        status({ messageId: 'wamid.2', status: 'read' }),
      ]),
    ).resolves.toBeUndefined();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1][1].messageId).toBe('wamid.2');
    expect(realtime.conversationChanged).toHaveBeenCalledTimes(1);
  });

  it('a failing channel lookup is isolated too', async () => {
    const { service, inbox } = build();
    inbox.findChannelByPlatformAccount
      .mockRejectedValueOnce(new Error('lookup failed'))
      .mockResolvedValueOnce(CHANNEL);
    await service.apply([
      status({ messageId: 'wamid.1' }),
      status({ messageId: 'wamid.2' }),
    ]);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][1].messageId).toBe('wamid.2');
  });
});

describe('WhatsAppDeliveryStatusService.apply: failed', () => {
  const failed = (over: Partial<ParsedWhatsAppStatus> = {}) =>
    status({
      status: 'failed',
      recipientId: '15550188',
      errors: [
        {
          code: 131049,
          title:
            'This message was not delivered to maintain healthy ecosystem engagement.',
          message: null,
          details: 'Healthy ecosystem engagement.',
        },
      ],
      ...over,
    });
  const delivered = () =>
    (apply.mock.calls[0][1] as { delivery: { error: unknown } }).delivery;

  it('131049 on a MARKETING template to +15550188 stores US_MARKETING in the Task 1 words', async () => {
    failureContext.mockResolvedValue({
      workspaceId: WS,
      conversationId: '1010:15550188',
      template: {
        templateId: 'tpl-1',
        name: 'weekend_box',
        category: 'MARKETING',
      },
    });
    const { service } = build();
    await service.apply([failed()]);
    expect(delivered()).toEqual({
      state: 'failed',
      at: AT.toISOString(),
      error: {
        code: 'US_MARKETING',
        metaCode: 131049,
        title:
          'Not delivered: WhatsApp doesn’t deliver marketing messages to US numbers.',
        detail: 'Meta error 131049. Send a utility template instead.',
      },
    });
  });

  it('names the contact by the first name of the thread in 131050', async () => {
    const { service } = build();
    await service.apply([
      failed({
        errors: [{ code: 131050, title: null, message: null, details: null }],
      }),
    ]);
    expect(firstName).toHaveBeenCalledWith(DB, {
      workspaceId: WS,
      channelId: 7,
      conversationId: '1010:15550177',
    });
    expect((delivered().error as { title: string }).title).toBe(
      'Not delivered: Asad turned off marketing messages from you.',
    );
  });

  it('a message with no stored template says "This message" and counts as UTILITY', async () => {
    failureContext.mockResolvedValue({
      workspaceId: WS,
      conversationId: '1010:15550177',
      template: null,
    });
    const { service } = build();
    await service.apply([
      failed({
        errors: [{ code: 132016, title: null, message: null, details: null }],
      }),
    ]);
    expect((delivered().error as { title: string }).title).toBe(
      'Not sent: This message is disabled.',
    );
    // 131049 to a US number is the marketing refusal only for MARKETING.
    apply.mockClear();
    await service.apply([failed()]);
    expect((delivered().error as { code: string }).code).toBe(
      'MARKETING_LIMIT',
    );
  });

  it('a paused template says when the pause ends, in the workspace time zone', async () => {
    pausedUntil.mockResolvedValue(new Date('2026-12-16T16:20:00.000Z'));
    zone.mockResolvedValue('Asia/Karachi');
    const { service } = build();
    await service.apply([
      failed({
        errors: [{ code: 132015, title: null, message: null, details: null }],
      }),
    ]);
    expect(pausedUntil).toHaveBeenCalledWith(DB, {
      workspaceId: WS,
      templateId: 'tpl-1',
    });
    expect((delivered().error as { detail: string }).detail).toContain(
      'after 9:20 PM',
    );
  });

  it('a code Meta gave no words for is PLATFORM_ERROR carrying that code', async () => {
    const { service } = build();
    await service.apply([
      failed({
        errors: [{ code: 999999, title: 'Odd', message: null, details: null }],
      }),
    ]);
    expect(delivered().error).toMatchObject({
      code: 'PLATFORM_ERROR',
      metaCode: 999999,
    });
  });

  it('a failed status with no errors is still a failure, never a thrown error', async () => {
    const { service } = build();
    await service.apply([failed({ errors: [] })]);
    expect(delivered().error).toMatchObject({
      code: 'PLATFORM_ERROR',
      metaCode: 0,
    });
  });

  it('a failed receipt for an unknown wamid is a no-op, not an error', async () => {
    failureContext.mockResolvedValue(null);
    apply.mockResolvedValue(null);
    const { service, realtime } = build();
    await expect(service.apply([failed()])).resolves.toBeUndefined();
    expect(realtime.conversationChanged).not.toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(Logger.prototype.error).not.toHaveBeenCalled();
  });

  it('sent, delivered and read read no failure context at all', async () => {
    const { service } = build();
    await service.apply([
      status({ status: 'sent' }),
      status({ status: 'delivered' }),
      status({ status: 'read' }),
    ]);
    expect(failureContext).not.toHaveBeenCalled();
    expect(firstName).not.toHaveBeenCalled();
  });
});
