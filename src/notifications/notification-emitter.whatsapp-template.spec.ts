import { NOTIFICATION_TYPES } from '../drizzle/schema/notifications.schema';
import { NotificationEmitterService } from './notification-emitter.service';

/** The bell when Meta changes a WhatsApp template (migration 0110). */
describe('NotificationEmitterService.whatsappTemplateUpdate', () => {
  it('whatsapp_template_update is a notification type', () => {
    expect(NOTIFICATION_TYPES).toContain('whatsapp_template_update');
  });

  function build() {
    const created = { id: 'n1', type: 'whatsapp_template_update' };
    const notifications = {
      create: jest.fn().mockResolvedValue(created),
      getUnreadCount: jest.fn().mockResolvedValue(4),
    };
    const gateway = {
      sendNotificationToUser: jest.fn(),
      sendUnreadCountUpdate: jest.fn(),
    };
    const emitter = new NotificationEmitterService(
      notifications as never,
      gateway as never,
    );
    return { created, notifications, gateway, emitter };
  }

  it('creates the notification with its priority, link and metadata, and pushes it live', async () => {
    const { created, notifications, gateway, emitter } = build();
    const metadata = { templateId: 't1', event: 'REJECTED' };

    await expect(
      emitter.whatsappTemplateUpdate('u1', 'weekend_box was rejected', 'Why', {
        priority: 'high',
        actionUrl: '/w/ws/library?tab=whatsapp&item=t1',
        metadata,
      }),
    ).resolves.toBe(created);

    expect(notifications.create).toHaveBeenCalledWith({
      userId: 'u1',
      type: 'whatsapp_template_update',
      title: 'weekend_box was rejected',
      message: 'Why',
      priority: 'high',
      metadata,
      actionUrl: '/w/ws/library?tab=whatsapp&item=t1',
    });
    expect(gateway.sendNotificationToUser).toHaveBeenCalledWith('u1', created);
    expect(gateway.sendUnreadCountUpdate).toHaveBeenCalledWith('u1', 4);
  });

  it('keeps a medium priority as given (it is not defaulted over)', async () => {
    const { notifications, emitter } = build();
    await emitter.whatsappTemplateUpdate('u1', 't', 'm', {
      priority: 'medium',
      actionUrl: '/x',
      metadata: {},
    });
    expect(notifications.create).toHaveBeenCalledWith(
      expect.objectContaining({ priority: 'medium' }),
    );
  });
});
