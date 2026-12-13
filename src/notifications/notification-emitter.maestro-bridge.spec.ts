import { NOTIFICATION_TYPES } from '../drizzle/schema/notifications.schema';
import { NotificationEmitterService } from './notification-emitter.service';

/** The bell when WhatsApp stops accepting a Maestro agent key (migration 0107). */
describe('NotificationEmitterService.maestroBridgeDisconnected', () => {
  it('maestro_bridge_disconnected is a notification type', () => {
    expect(NOTIFICATION_TYPES).toContain('maestro_bridge_disconnected');
  });

  it('creates the notification and pushes it live', async () => {
    const created = { id: 'n1', type: 'maestro_bridge_disconnected' };
    const notifications = {
      create: jest.fn().mockResolvedValue(created),
      getUnreadCount: jest.fn().mockResolvedValue(2),
    };
    const gateway = {
      sendNotificationToUser: jest.fn(),
      sendUnreadCountUpdate: jest.fn(),
    };
    const emitter = new NotificationEmitterService(
      notifications as never,
      gateway as never,
    );

    await expect(
      emitter.maestroBridgeDisconnected('u1', {
        channel: 'whatsapp',
        reason: 'key_invalid',
      }),
    ).resolves.toBe(created);

    expect(notifications.create).toHaveBeenCalledWith({
      userId: 'u1',
      type: 'maestro_bridge_disconnected',
      title: 'Maestro disconnected from WhatsApp',
      message: expect.stringContaining('Reconnect'),
      priority: 'high',
      metadata: { channel: 'whatsapp', reason: 'key_invalid' },
      actionUrl: undefined,
    });
    expect(gateway.sendNotificationToUser).toHaveBeenCalledWith('u1', created);
    expect(gateway.sendUnreadCountUpdate).toHaveBeenCalledWith('u1', 2);
  });
});
